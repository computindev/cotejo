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

describe('Cotejo Server + MCP Streamable HTTP End-to-End Integration (Postgres 17 + FORCE RLS)', () => {
  let adminPool: pg.Pool;
  let runtimePool: pg.Pool;

  const tenantId = crypto.randomUUID();
  const legalEntityId = crypto.randomUUID();
  const origin = 'http://localhost:5173';
  const secret = 'e2e-signing-secret-32-chars-minimum!';

  let app: ReturnType<typeof createCotejoApp>;

  beforeAll(async () => {
    adminPool = createPool(ADMIN_URL);
    runtimePool = createPool(RUNTIME_URL);

    await adminPool.query(`INSERT INTO tenants (id, name) VALUES ($1, 'Cotejo E2E Corp')`, [
      tenantId,
    ]);
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES ($1, $2, 'Cotejo E2E SpA', 'CL')`,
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
        if (req.headers.get('authorization') !== 'Bearer valid-session') return null;
        return {
          actorId: 'cfo@e2e.cl',
          role: 'cfo',
          scope: { tenantId, legalEntityId },
        };
      },
    });
  });

  afterAll(async () => {
    await runtimePool.end();
    await adminPool.end();
  });

  it('blocks cross-origin JSON POST mutations with 403 CSRF_BLOCKED', async () => {
    const res = await app.request('/api/decisions', {
      method: 'POST',
      headers: {
        authorization: 'Bearer valid-session',
        'content-type': 'application/json',
        origin: 'https://evil-attacker.example',
      },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(403);
    const json = (await res.json()) as { error: string };
    expect(json.error).toBe('CSRF_BLOCKED');
  });

  it('executes full vertical slice: RCV CSV -> missing_evidence -> clean RPETC -> D1 -> CSV export -> late XML cession -> blocked export + MCP draft URL', async () => {
    const authHeaders = {
      authorization: 'Bearer valid-session',
      'content-type': 'application/json',
      origin,
    };

    // 1. Upload SII RCV CSV with 1 DTE 33
    const rcvCsv = [
      'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total',
      '33;76.086.428-5;Logistica Austral SpA;5050;01/11/2026;8900000',
    ].join('\n');

    const rcvRes = await app.request('/api/ingest/rcv', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ csv: rcvCsv }),
    });
    expect(rcvRes.status).toBe(200);
    const rcvJson = (await rcvRes.json()) as {
      results: Array<{ obligationId: string; assessmentResult: string }>;
    };
    expect(rcvJson.results).toHaveLength(1);
    expect(rcvJson.results[0]?.assessmentResult).toBe('missing_evidence');
    const obligationId = rcvJson.results[0]!.obligationId;

    // 2. Upload empty complete RPETC snapshot -> obligation becomes clean
    const cleanRpetc = siiCessionsTxt();
    const rpetc1 = await app.request('/api/ingest/rpetc', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        format: 'csv',
        content: cleanRpetc,
        status: 'complete',
        downloadedAt: new Date().toISOString(),
      }),
    });
    expect(rpetc1.status).toBe(200);

    // Fetch queue to get clean assessmentId
    const q1 = await app.request('/api/queue', {
      headers: { authorization: 'Bearer valid-session' },
    });
    const q1Json = (await q1.json()) as {
      items: Array<{
        obligationId: string;
        latestAssessment: { id: string; result: string };
      }>;
    };
    const itemClean = q1Json.items.find((i) => i.obligationId === obligationId)!;
    expect(itemClean.latestAssessment.result).toBe('clean');

    // 3. Authenticated CFO approves D1
    const decRes = await app.request('/api/decisions', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        obligationId,
        expectedAssessmentId: itemClean.latestAssessment.id,
        action: 'approve_for_payment',
        idempotencyKey: `e2e-approve-${obligationId}`,
        rationale: 'Clean RPETC verified prior to bank batch',
      }),
    });
    expect(decRes.status).toBe(201);

    // 4. Payment batch CSV export SUCCEEDS while clean & actively approved
    const exp1 = await app.request('/api/export/payment-batch', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ obligationIds: [obligationId] }),
    });
    expect(exp1.status).toBe(200);
    const csvText = await exp1.text();
    expect(csvText).toContain('76086428-5');
    expect(csvText).toContain('8900000');

    // 5. Late RPETC XML cession arrives -> recheck marks exception & supersedes D1
    const lateXml = `
      <AEC><Cesion>
        <IdDTE><TipoDTE>33</TipoDTE><RUTEmisor>76.086.428-5</RUTEmisor><Folio>5050</Folio></IdDTE>
        <Cesionario><RUT>96.888.777-K</RUT><RazonSocial>Factoring Sur S.A.</RazonSocial></Cesionario>
        <FchCesion>2026-11-01</FchCesion>
      </Cesion></AEC>
    `;
    const rpetc2 = await app.request('/api/ingest/rpetc', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        format: 'xml',
        content: lateXml,
        status: 'complete',
        downloadedAt: new Date().toISOString(),
      }),
    });
    expect(rpetc2.status).toBe(200);
    const rpetc2Json = (await rpetc2.json()) as {
      matchedCessions: number;
      reevaluated: Array<{ obligationId: string; result: string; supersededDecisionIds: string[] }>;
    };
    expect(rpetc2Json.matchedCessions).toBe(1);
    const reeval = rpetc2Json.reevaluated.find((r) => r.obligationId === obligationId)!;
    expect(reeval.result).toBe('exception');
    expect(reeval.supersededDecisionIds).toHaveLength(1);

    // 6. Payment batch CSV export is now STRICTLY BLOCKED (409 Conflict)!
    const exp2 = await app.request('/api/export/payment-batch', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ obligationIds: [obligationId] }),
    });
    expect(exp2.status).toBe(409);
    const exp2Json = (await exp2.json()) as {
      error: string;
      blockedItems: Array<{ obligationId: string; reason: string }>;
    };
    expect(exp2Json.error).toBe('PAYMENT_BATCH_BLOCKED');
    expect(exp2Json.blockedItems[0]?.reason).toContain('ASSESSMENT_NOT_CLEAN:exception');

    // 7. MCP Streamable HTTP: agent lists tools, inspects exception queue, and creates a signed draft URL
    const mcpHeaders = {
      authorization: 'Bearer valid-session',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };

    const mcpList = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {},
      }),
    });
    expect(mcpList.status).toBe(200);
    const mcpListJson = (await mcpList.json()) as {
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

    // Fetch latest assessmentId from queue
    const q2 = await app.request('/api/queue?results=exception', {
      headers: { authorization: 'Bearer valid-session' },
    });
    const q2Json = (await q2.json()) as {
      items: Array<{ obligationId: string; latestAssessment: { id: string } }>;
    };
    const latestExceptionAssessmentId = q2Json.items[0]!.latestAssessment.id;

    // Agent calls propose_decision_draft via MCP
    const mcpDraft = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'propose_decision_draft',
          arguments: {
            obligationId,
            expectedAssessmentId: latestExceptionAssessmentId,
            proposedAction: 'redirect_to_cessionaire',
            rationale: 'Factoring Sur S.A. cession detected in RPETC XML',
            agentLabel: 'claude-teams',
          },
        },
      }),
    });
    expect(mcpDraft.status).toBe(200);
    const mcpDraftJson = (await mcpDraft.json()) as {
      result: { content: Array<{ text: string }> };
    };
    const draftBody = JSON.parse(mcpDraftJson.result.content[0]!.text) as {
      binding: boolean;
      reviewUrl: string;
    };
    expect(draftBody.binding).toBe(false);
    expect(draftBody.reviewUrl).toContain('/review#draft=');

    // Server verifies the signed draft token cleanly
    const token = new URL(draftBody.reviewUrl).hash.slice('#draft='.length);
    const verifyRes = await app.request(
      '/api/drafts/verify',
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer valid-session',
          'content-type': 'application/json',
          origin,
        },
        body: JSON.stringify({ token }),
      },
    );
    expect(verifyRes.status).toBe(200);
    const verifyJson = (await verifyRes.json()) as {
      valid: boolean;
      draft: { proposedAction: string; agentLabel: string };
    };
    expect(verifyJson.valid).toBe(true);
    expect(verifyJson.draft.proposedAction).toBe('redirect_to_cessionaire');
    expect(verifyJson.draft.agentLabel).toBe('claude-teams');
  });

  it('enforces Policy Engine API lifecycle (409 on shadow->enforce jump, full shadow->propose->enforce, auto-demote, archive) and read-only MCP list_policies', async () => {
    const authHeaders = {
      authorization: 'Bearer valid-session',
      'content-type': 'application/json',
      origin,
    };
    const mcpHeaders = {
      authorization: 'Bearer valid-session',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };

    const ruleKey = 'e2e-redirect-factoring-dte33';

    // 1. Create v1 in shadow mode
    const createRes = await app.request('/api/policies', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        ruleKey,
        definition: {
          matchIssuerRut: '76.086.428-5',
          matchDocumentType: 'dte_33',
          maxAmountClp: 10_000_000,
          recommendedAction: 'redirect_to_cessionaire',
          rationaleTemplate: 'Redirect ceded DTE 33 from Logistica Austral to verified cessionaire',
        },
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      ruleKey: string;
      version: number;
      mode: string;
      shadowMatches: number;
      shadowConflicts: number;
    };
    expect(created).toMatchObject({
      ruleKey,
      version: 1,
      mode: 'shadow',
      shadowMatches: 0,
      shadowConflicts: 0,
    });

    // 2. Direct jump shadow -> enforce MUST return 409 POLICY_TRANSITION_DENIED
    const jumpRes = await app.request(`/api/policies/${ruleKey}/transition`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ targetMode: 'enforce' }),
    });
    expect(jumpRes.status).toBe(409);
    const jumpJson = (await jumpRes.json()) as { error: string; reason: string };
    expect(jumpJson).toMatchObject({
      error: 'POLICY_TRANSITION_DENIED',
      reason: 'CANNOT_SKIP_PROPOSE_STAGE',
    });

    // 3. Record 1 shadow match -> promote shadow -> propose
    const match1 = await app.request(`/api/policies/${ruleKey}/shadow-outcome`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ matched: true }),
    });
    expect(match1.status).toBe(200);
    expect(((await match1.json()) as { version: number; shadowMatches: number })).toMatchObject({
      version: 2,
      shadowMatches: 1,
    });

    const toPropose = await app.request(`/api/policies/${ruleKey}/transition`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ targetMode: 'propose' }),
    });
    expect(toPropose.status).toBe(200);
    expect(((await toPropose.json()) as { version: number; mode: string })).toMatchObject({
      version: 3,
      mode: 'propose',
    });

    // 4. Record 2nd shadow match -> promote propose -> enforce
    const match2 = await app.request(`/api/policies/${ruleKey}/shadow-outcome`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ matched: true }),
    });
    expect(match2.status).toBe(200);
    expect(((await match2.json()) as { version: number; shadowMatches: number })).toMatchObject({
      version: 4,
      shadowMatches: 2,
    });

    const toEnforce = await app.request(`/api/policies/${ruleKey}/transition`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ targetMode: 'enforce' }),
    });
    expect(toEnforce.status).toBe(200);
    expect(((await toEnforce.json()) as { version: number; mode: string })).toMatchObject({
      version: 5,
      mode: 'enforce',
    });

    // 5. GET /api/policies reflects enforce state
    const listRes = await app.request('/api/policies', {
      headers: { authorization: 'Bearer valid-session' },
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      count: number;
      policies: Array<{ ruleKey: string; version: number; mode: string; shadowMatches: number }>;
    };
    expect(listJson.count).toBe(1);
    expect(listJson.policies[0]).toMatchObject({
      ruleKey,
      version: 5,
      mode: 'enforce',
      shadowMatches: 2,
    });

    // 6. MCP read-only list_policies returns the enforced policy
    const mcpPolicies = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'list_policies',
          arguments: {},
        },
      }),
    });
    expect(mcpPolicies.status).toBe(200);
    const mcpPoliciesJson = (await mcpPolicies.json()) as {
      result: { content: Array<{ text: string }> };
    };
    const parsedMcp = JSON.parse(mcpPoliciesJson.result.content[0]!.text) as {
      count: number;
      policies: Array<{ ruleKey: string; mode: string; version: number }>;
    };
    expect(parsedMcp.count).toBe(1);
    expect(parsedMcp.policies[0]).toMatchObject({
      ruleKey,
      mode: 'enforce',
      version: 5,
    });

    // 7. Shadow conflict in enforce auto-demotes to propose
    const conflictRes = await app.request(`/api/policies/${ruleKey}/shadow-outcome`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ matched: false }),
    });
    expect(conflictRes.status).toBe(200);
    expect(
      ((await conflictRes.json()) as { version: number; mode: string; shadowConflicts: number }),
    ).toMatchObject({
      version: 6,
      mode: 'propose',
      shadowConflicts: 1,
    });

    // 8. Archive rule and confirm terminal rejection
    const archiveRes = await app.request(`/api/policies/${ruleKey}/transition`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ targetMode: 'archived' }),
    });
    expect(archiveRes.status).toBe(200);
    expect(((await archiveRes.json()) as { version: number; mode: string })).toMatchObject({
      version: 7,
      mode: 'archived',
    });

    const reopenRes = await app.request(`/api/policies/${ruleKey}/transition`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ targetMode: 'shadow' }),
    });
    expect(reopenRes.status).toBe(409);
    expect(((await reopenRes.json()) as { reason: string }).reason).toBe(
      'ARCHIVED_RULE_IS_TERMINAL',
    );
  });
});
