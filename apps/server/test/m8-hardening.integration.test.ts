import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  assertRuntimeRole,
  createPool,
  recordSourceSnapshot,
  upsertTenantMembership,
  withTenantTx,
} from '@cotejo/db';
import { listVaultCredentialsForDispatcher } from '@cotejo/db/vault';
import { createCotejoApp } from '../src/app.js';
import { ACTIVE_ENTITY_COOKIE_NAME, createCotejoAuth } from '../src/auth.js';
import { createPgVaultServicePort } from '../src/pg-vault-port.js';
import { discoverStaleSnapshotsFromDb, recordSyncRunToDb } from '../src/sync-worker.js';
import { BUYER_RUT, siiCessionsTxt } from './sii-fixtures.js';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';
const AUTH_RUNTIME_URL =
  process.env.DATABASE_AUTH_URL ??
  'postgres://auth_runtime:auth_runtime_dev_only@127.0.0.1:5439/cotejo_dev';
const DISPATCHER_URL =
  process.env.DATABASE_DISPATCHER_URL ??
  'postgres://dispatcher_role:dispatcher_dev_only@127.0.0.1:5439/cotejo_dev';

function mergeSetCookies(res: Response, jar: Map<string, string>): void {
  const rawList =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie')!]
        : [];

  for (const raw of rawList) {
    const [pair, ...attrs] = raw.split(';').map((s) => s.trim());
    if (!pair) continue;
    const eqIdx = pair.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = pair.slice(0, eqIdx);
    const value = pair.slice(eqIdx + 1);
    const isExpired = attrs.some((a) => /^max-age=0$/i.test(a));
    if (isExpired || value === '') {
      jar.delete(name);
    } else {
      jar.set(name, value);
    }
  }
}

function cookieHeader(jar: Map<string, string>): string {
  return Array.from(jar.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

describe('Milestone 8 P0/P1 Server & MCP Hardening Regression Suite (PG17 + FORCE RLS)', () => {
  let adminPool: pg.Pool;
  let runtimePool: pg.Pool;
  let authPool: pg.Pool;
  let dispatcherPool: pg.Pool;

  const tenantA = crypto.randomUUID();
  const entityExport = crypto.randomUUID();
  const entityBankWarn = crypto.randomUUID();
  const entityCookieAuth = crypto.randomUUID();
  const entityVaultLive = crypto.randomUUID();
  const tenantB = crypto.randomUUID();
  const entityOther = crypto.randomUUID();

  const origin = 'http://localhost:5173';
  const authBaseUrl = 'http://127.0.0.1:4100';
  const draftSecret = 'm8-hardening-draft-secret-32chars!!';
  const betterAuthSecret = 'm8-hardening-better-auth-secret-32!';

  beforeAll(async () => {
    adminPool = createPool(ADMIN_URL);
    runtimePool = createPool(RUNTIME_URL);
    authPool = createPool(AUTH_RUNTIME_URL);
    dispatcherPool = createPool(DISPATCHER_URL);

    await assertRuntimeRole(runtimePool, 'app_runtime');
    await assertRuntimeRole(authPool, 'auth_runtime');
    await assertRuntimeRole(dispatcherPool, 'dispatcher_role');

    await adminPool.query(
      `INSERT INTO tenants (id, name) VALUES ($1, 'M8 Hardening Corp'), ($2, 'M8 Rival Corp')`,
      [tenantA, tenantB],
    );

    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES
         ($1, $2, 'M8 Export SpA', 'CL'),
         ($1, $3, 'M8 BankWarn SpA', 'CL'),
         ($1, $4, 'M8 CookieAuth SpA', 'CL'),
         ($1, $5, 'M8 VaultLive SpA', 'CL'),
         ($6, $7, 'M8 Rival SpA', 'CL')`,
      [
        tenantA,
        entityExport,
        entityBankWarn,
        entityCookieAuth,
        entityVaultLive,
        tenantB,
        entityOther,
      ],
    );
    await adminPool.query(
      `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
       VALUES ($1, $2, $3, 'CL_RUT', $4)`,
      [tenantA, entityExport, crypto.randomUUID(), BUYER_RUT],
    );
  });

  afterAll(async () => {
    await dispatcherPool.end();
    await authPool.end();
    await runtimePool.end();
    await adminPool.end();
  });

  function createScopedApp(legalEntityId: string) {
    return createCotejoApp({
      pool: runtimePool,
      allowedOrigins: [origin],
      webBaseUrl: origin,
      draftSigningSecret: draftSecret,
      resolveSession: async (req) => {
        if (req.headers.get('authorization') !== 'Bearer m8-session') return null;
        return {
          actorId: 'cfo@m8.test',
          role: 'owner',
          scope: { tenantId: tenantA, legalEntityId },
        };
      },
    });
  }

  it('(a)(b)(c) hardens /api/export/payment-batch: rejects duplicate IDs (400), exports net payable minus DTE 61, blocks net<=0, blocks Control #3 economic duplicate, blocks unassessed cession race, allows PAYMENT_NOT_FOUND_IN_STATEMENT', async () => {
    const app = createScopedApp(entityExport);
    const scope = { tenantId: tenantA, legalEntityId: entityExport };
    const authHeaders = {
      authorization: 'Bearer m8-session',
      'content-type': 'application/json',
      origin,
    };

    // Ingest:
    // - 7001 (1,000,000 CLP) + DTE 61 6701 (300,000 CLP) -> net payable = 700,000 CLP
    // - 7002 (500,000 CLP) + DTE 61 6702 (500,000 CLP) -> net payable = 0 CLP (must block!)
    // - 7003 & 7004 (same issuer, same 2,500,000 CLP within 1 day -> Control #3 ECONOMIC_DUPLICATE_CANDIDATE!)
    // - 7005 (1,200,000 CLP) -> clean, later receives raw unassessed sii_rpetc_cession evidence
    const rcvCsv = [
      'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Fecha Recepcion;Monto Total',
      '33;76.086.428-5;Logistica Austral SpA;7001;01/11/2026;01/11/2026;1000000',
      '61;76.086.428-5;Logistica Austral SpA;6701;02/11/2026;02/11/2026;300000',
      '33;76.555.444-3;Maestranza Central Ltda;7002;01/11/2026;01/11/2026;500000',
      '61;76.555.444-3;Maestranza Central Ltda;6702;02/11/2026;02/11/2026;500000',
      '33;77.234.567-6;Servicios Cordillera SpA;7003;01/11/2026;01/11/2026;2500000',
      '33;77.234.567-6;Servicios Cordillera SpA;7004;02/11/2026;02/11/2026;2500000',
      '33;77.890.123-4;Transportes Pacifico S.A.;7005;01/11/2026;01/11/2026;1200000',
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

    // Upload clean complete RPETC snapshot so all DTE 33s become Control #1 clean
    const cleanRpetc = siiCessionsTxt();
    const rpetcRes = await app.request('/api/ingest/rpetc', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        format: 'csv',
        content: cleanRpetc,
        status: 'complete',
        downloadedAt: new Date().toISOString(),
      }),
    });
    expect(rpetcRes.status).toBe(200);

    // Link credit notes 6701 -> 7001 (partial) and 6702 -> 7002 (full)
    expect(
      (
        await app.request(`/api/obligations/${idByFolio.get('7001')}/credit-notes`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ creditNoteObligationId: idByFolio.get('6701') }),
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await app.request(`/api/obligations/${idByFolio.get('7002')}/credit-notes`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ creditNoteObligationId: idByFolio.get('6702') }),
        })
      ).status,
    ).toBe(201);

    // Also ingest a complete bank statement paying an unrelated folio so Control #2 marks
    // 7001 as PAYMENT_NOT_FOUND_IN_STATEMENT (proving pre-payment unpaid status does NOT block!)
    const bankCsv = [
      'Fecha;Descripcion;Cargo;Abono;RUT;Folio;ID Operacion',
      '03/11/2026;TEF Otro Proveedor Folio 9999;100.000;;76.086.428-5;9999;OP-OTHER-9999',
    ].join('\n');
    expect(
      (
        await app.request('/api/ingest/bank-statement', {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ format: 'csv', content: bankCsv, status: 'complete' }),
        })
      ).status,
    ).toBe(200);

    // Approve all four DTE 33s on their latest clean Control #1 assessment
    const queueRes = await app.request('/api/queue?limit=20', {
      headers: { authorization: 'Bearer m8-session' },
    });
    expect(queueRes.status).toBe(200);
    const queueJson = (await queueRes.json()) as {
      items: Array<{ obligationId: string; folio: string; latestAssessment: { id: string } }>;
    };
    const assByFolio = new Map(
      queueJson.items.map((item) => [item.folio, item.latestAssessment.id]),
    );

    for (const folio of ['7001', '7002', '7003', '7005']) {
      const decRes = await app.request('/api/decisions', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          obligationId: idByFolio.get(folio),
          expectedAssessmentId: assByFolio.get(folio),
          action: 'approve_for_payment',
          idempotencyKey: `m8-approve-${folio}`,
          rationale: `Approve ${folio} for M8 export hardening test`,
        }),
      });
      expect(decRes.status).toBe(201);
    }

    // (a) Duplicate obligationIds MUST return 400 DUPLICATE_OBLIGATION_IDS
    const dupIdRes = await app.request('/api/export/payment-batch', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        obligationIds: [idByFolio.get('7001'), idByFolio.get('7001')],
      }),
    });
    expect(dupIdRes.status).toBe(400);
    expect(await dupIdRes.json()).toEqual({ error: 'DUPLICATE_OBLIGATION_IDS' });

    // (b) Linked DTE 61 credit note reduces exported CSV amount to net payable (1,000,000 - 300,000 = 700,000)
    //     and PAYMENT_NOT_FOUND_IN_STATEMENT does NOT block pre-payment export!
    const netExportRes = await app.request('/api/export/payment-batch', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ obligationIds: [idByFolio.get('7001')] }),
    });
    expect(netExportRes.status).toBe(200);
    expect(netExportRes.headers.get('x-cotejo-total-clp')).toBe('700000');
    const netCsv = await netExportRes.text();
    expect(netCsv).toContain(';7001;700000;');
    expect(netCsv).not.toContain(';7001;1000000;');

    // (b2) Fully credited obligation (netPayable <= 0) MUST block with 409
    const zeroNetRes = await app.request('/api/export/payment-batch', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ obligationIds: [idByFolio.get('7002')] }),
    });
    expect(zeroNetRes.status).toBe(409);
    const zeroNetJson = (await zeroNetRes.json()) as {
      error: string;
      blockedItems: Array<{ reason: string }>;
    };
    expect(zeroNetJson.error).toBe('PAYMENT_BATCH_BLOCKED');
    expect(zeroNetJson.blockedItems.some((b) => b.reason === 'NET_PAYABLE_ZERO_OR_FULLY_CREDITED')).toBe(
      true,
    );

    // (c) Control #3 economic duplicate (7003) MUST block payment export with 409!
    const econDupRes = await app.request('/api/export/payment-batch', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ obligationIds: [idByFolio.get('7003')] }),
    });
    expect(econDupRes.status).toBe(409);
    const econDupJson = (await econDupRes.json()) as {
      error: string;
      blockedItems: Array<{ reason: string }>;
    };
    expect(econDupJson.error).toBe('PAYMENT_BATCH_BLOCKED');
    expect(
      econDupJson.blockedItems.some((b) =>
        b.reason.includes('DUPLICATE_OBLIGATION_BLOCKED:ECONOMIC_DUPLICATE_CANDIDATE'),
      ),
    ).toBe(true);

    // (c2) Unassessed sii_rpetc_cession evidence arriving after a clean assessment MUST block export!
    const raceSnap = await recordSourceSnapshot(runtimePool, scope, {
      source: 'sii_rpetc',
      status: 'complete',
      windowStart: new Date('2026-01-01T00:00:00Z'),
      windowEnd: new Date(Date.now() + 24 * 60 * 60 * 1000),
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
      payloadSha256: crypto.createHash('sha256').update('race-cession').digest('hex'),
    });
    await withTenantTx(
      runtimePool,
      scope,
      async (client) => {
        await client.query(
          `INSERT INTO evidence
             (tenant_id, legal_entity_id, id, obligation_id, source_snapshot_id, kind, payload, effective_at)
           VALUES ($1, $2, $3, $4, $5, 'sii_rpetc_cession', $6::jsonb, clock_timestamp())`,
          [
            scope.tenantId,
            scope.legalEntityId,
            crypto.randomUUID(),
            idByFolio.get('7005'),
            raceSnap.id,
            JSON.stringify({
              cessionaireRut: '96888777-K',
              cessionaireName: 'Factoring Race S.A.',
            }),
          ],
        );
      },
      { serializeEntityWrites: true },
    );

    const raceExportRes = await app.request('/api/export/payment-batch', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ obligationIds: [idByFolio.get('7005')] }),
    });
    expect(raceExportRes.status).toBe(409);
    const raceExportJson = (await raceExportRes.json()) as {
      error: string;
      blockedItems: Array<{ reason: string }>;
    };
    expect(raceExportJson.error).toBe('PAYMENT_BATCH_BLOCKED');
    expect(
      raceExportJson.blockedItems.some((b) => b.reason === 'UNASSESSED_RPETC_CESSION_EVIDENCE'),
    ).toBe(true);

    // Queue ?limit=1 forwarding & GET /api/obligations/:id/audit UUID validation
    const limitedQueueRes = await app.request('/api/queue?limit=1', {
      headers: { authorization: 'Bearer m8-session' },
    });
    expect(limitedQueueRes.status).toBe(200);
    expect(((await limitedQueueRes.json()) as { items: unknown[] }).items).toHaveLength(1);

    const badAuditUuidRes = await app.request('/api/obligations/not-a-uuid/audit', {
      headers: { authorization: 'Bearer m8-session' },
    });
    expect(badAuditUuidRes.status).toBe(400);
    expect(await badAuditUuidRes.json()).toEqual({ error: 'INVALID_OBLIGATION_ID' });
  });

  it('(d)(e) enforces mcp:read-only scope & rejects invalid/unauthorized cotejo_active_entity cookie with 403 on reads and writes', async () => {
    const auth = createCotejoAuth({
      authPool,
      secret: betterAuthSecret,
      baseURL: authBaseUrl,
      trustedOrigins: [origin, authBaseUrl],
    });

    const app = createCotejoApp({
      pool: runtimePool,
      auth,
      authPool,
      allowedOrigins: [origin, authBaseUrl],
      webBaseUrl: origin,
      draftSigningSecret: draftSecret,
    });

    const email = `m8-cfo-${crypto.randomUUID().slice(0, 8)}@m8.test`;
    const jar = new Map<string, string>();
    const signUpRes = await app.request('/api/auth/sign-up/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ email, password: 'M8StrongPassword2026!', name: 'M8 CFO' }),
    });
    expect(signUpRes.status).toBe(200);
    const userId = ((await signUpRes.json()) as { user: { id: string } }).user.id;
    mergeSetCookies(signUpRes, jar);

    await upsertTenantMembership(authPool, {
      userId,
      tenantId: tenantA,
      legalEntityId: entityCookieAuth,
      role: 'owner',
    });

    // (e) Unauthorized cookie targeting Tenant B MUST fail closed with 403 on POST write (never write to entityCookieAuth!)
    const unauthorizedJar = new Map(jar);
    unauthorizedJar.set(ACTIVE_ENTITY_COOKIE_NAME, `${tenantB}:${entityOther}`);

    const badWriteRes = await app.request('/api/ingest/rcv', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin,
        cookie: cookieHeader(unauthorizedJar),
      },
      body: JSON.stringify({
        csv: 'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total\n33;76.086.428-5;Test;123;01/11/2026;1000',
      }),
    });
    expect(badWriteRes.status).toBe(403);
    expect(await badWriteRes.json()).toEqual({ error: 'FORBIDDEN_ENTITY_SCOPE' });

    // Confirm ZERO obligations were written to entityCookieAuth!
    const cleanQueueRes = await app.request('/api/queue', {
      headers: { cookie: cookieHeader(jar) },
    });
    expect(cleanQueueRes.status).toBe(200);
    expect(((await cleanQueueRes.json()) as { count: number }).count).toBe(0);

    // (d) Mint mcp:read-only API key and verify propose_decision_draft is absent & fails when called
    const keyRes = await app.request('/api/auth/api-keys', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin,
        cookie: cookieHeader(jar),
      },
      body: JSON.stringify({ label: 'M8 Read-Only Key', scopes: ['mcp:read'] }),
    });
    expect(keyRes.status).toBe(201);
    const { rawKey } = (await keyRes.json()) as { rawKey: string };

    const listRes = await app.request('/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${rawKey}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(listRes.status).toBe(200);
    const listedNames = (
      (await listRes.json()) as { result: { tools: Array<{ name: string }> } }
    ).result.tools.map((t) => t.name);
    expect(listedNames).toHaveLength(11);
    expect(listedNames).not.toContain('propose_decision_draft');

    const draftCallRes = await app.request('/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${rawKey}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'propose_decision_draft',
          arguments: {
            obligationId: crypto.randomUUID(),
            expectedAssessmentId: crypto.randomUUID(),
            proposedAction: 'hold_payment',
            rationale: 'Blocked by mcp:read-only key',
          },
        },
      }),
    });
    const draftCallJson = (await draftCallRes.json()) as {
      error?: unknown;
      result?: { isError?: boolean };
    };
    expect(Boolean(draftCallJson.error) || draftCallJson.result?.isError === true).toBe(true);
  });

  it('(f)(g) returns 400 INVALID_JSON on malformed JSON across POST routes and downgrades bank-statement warnings to partial', async () => {
    const app = createScopedApp(entityBankWarn);
    const rawHeaders = {
      authorization: 'Bearer m8-session',
      'content-type': 'application/json',
      origin,
    };

    // (f) Malformed JSON body returns 400 INVALID_JSON (never 500)
    for (const path of [
      '/api/ingest/rcv',
      '/api/ingest/rpetc',
      '/api/ingest/bank-statement',
      '/api/decisions',
      '/api/export/payment-batch',
      '/api/policies',
    ]) {
      const badJsonRes = await app.request(path, {
        method: 'POST',
        headers: rawHeaders,
        body: '{bad-json',
      });
      expect(badJsonRes.status).toBe(400);
      expect(await badJsonRes.json()).toEqual({ error: 'INVALID_JSON' });
    }

    // (g) Bank statement with a skipped/invalid row MUST downgrade complete -> partial (never false clean!)
    const rcvRes = await app.request('/api/ingest/rcv', {
      method: 'POST',
      headers: rawHeaders,
      body: JSON.stringify({
        csv: [
          'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total',
          '33;76.086.428-5;Logistica Austral SpA;8801;01/11/2026;1500000',
        ].join('\n'),
      }),
    });
    expect(rcvRes.status).toBe(200);

    const bankCsvWithWarning = [
      'Fecha;Descripcion;Cargo;Abono;RUT;Folio;ID Operacion',
      '04/11/2026;TEF Logistica Austral Folio 8801;1.500.000;;76.086.428-5;8801;OP-8801-OK',
      'not-a-date;Broken Row;not-a-number;;76.086.428-5;8801;OP-8801-BROKEN',
    ].join('\n');

    const bankRes = await app.request('/api/ingest/bank-statement', {
      method: 'POST',
      headers: rawHeaders,
      body: JSON.stringify({
        format: 'csv',
        content: bankCsvWithWarning,
        status: 'complete',
      }),
    });
    expect(bankRes.status).toBe(200);
    const bankJson = (await bankRes.json()) as {
      status: string;
      warnings: string[];
      reevaluated: Array<{ folio: string; result: string; reasonCode: string }>;
    };
    expect(bankJson.warnings.length).toBeGreaterThan(0);
    expect(bankJson.status).toBe('partial');
    expect(bankJson.reevaluated.find((r) => r.folio === '8801')).toMatchObject({
      result: 'missing_evidence',
      reasonCode: 'BANK_SNAPSHOT_INCOMPLETE',
    });
  });

  it('(h) wires live PG17 createPgVaultServicePort (trigger error mapping + CAS widen + revoke) and SyncDispatcher DB discovery', async () => {
    const { publicKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    const vaultPort = createPgVaultServicePort({
      authPool,
      publicKeyPem: publicKey,
      kekId: 'm8-test-kek',
    });

    const app = createCotejoApp({
      pool: runtimePool,
      allowedOrigins: [origin],
      webBaseUrl: origin,
      draftSigningSecret: draftSecret,
      vault: vaultPort,
      resolveSession: async (req) => {
        if (req.headers.get('authorization') !== 'Bearer m8-vault') return null;
        return {
          actorId: 'owner@m8-vault.test',
          role: 'owner',
          scope: { tenantId: tenantA, legalEntityId: entityVaultLive },
        };
      },
    });

    const headers = {
      authorization: 'Bearer m8-vault',
      'content-type': 'application/json',
      origin,
    };

    // Create credential in live PG17 vault
    const createRes = await app.request('/api/vault/credentials', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        provider: 'banco_chile',
        label: 'M8 Live PG Vault Cred',
        secretPayload: { clientId: 'bc-1', secret: 'super-secret' },
        policy: {
          hosts: ['api.bancochile.cl', 'oauth.bancochile.cl'],
          operations: ['bank_statement_pull', 'balances_read'],
          expiresAt: '2027-12-31T00:00:00.000Z',
        },
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string; lock: { seq: number } };
    expect(created.lock.seq).toBe(1);

    // Invalid narrow (attempts to add unauthorized host) -> PG17 VAULT_LOCK_NARROW_VIOLATION mapped to 400 VAULT_INVALID_NARROW_POLICY
    const badNarrowRes = await app.request(`/api/vault/credentials/${created.id}/narrow`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        policy: {
          hosts: ['api.bancochile.cl', 'evil.example.com'],
          operations: ['bank_statement_pull'],
          expiresAt: '2027-12-31T00:00:00.000Z',
        },
      }),
    });
    expect(badNarrowRes.status).toBe(400);
    expect(await badNarrowRes.json()).toMatchObject({
      error: 'VAULT_INVALID_NARROW_POLICY',
    });

    // Valid narrow -> seq 2
    const goodNarrowRes = await app.request(`/api/vault/credentials/${created.id}/narrow`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        policy: {
          hosts: ['api.bancochile.cl'],
          operations: ['bank_statement_pull'],
          expiresAt: '2027-12-31T00:00:00.000Z',
        },
      }),
    });
    expect(goodNarrowRes.status).toBe(200);
    expect(((await goodNarrowRes.json()) as { lock: { seq: number } }).lock.seq).toBe(2);

    // Widen request -> seq 3, stale CAS baseSeq=2 -> 409 VAULT_STALE_WIDEN_CAS, valid baseSeq=3 -> seq 4
    const widenReqRes = await app.request(
      `/api/vault/credentials/${created.id}/widen-request`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          proposedPolicy: {
            hosts: ['api.bancochile.cl', 'oauth.bancochile.cl'],
            operations: ['bank_statement_pull', 'balances_read'],
            expiresAt: '2027-12-31T00:00:00.000Z',
          },
          reason: 'Restore OAuth host',
        }),
      },
    );
    expect(widenReqRes.status).toBe(200);
    expect(((await widenReqRes.json()) as { lock: { pendingWidenSeq: number } }).lock.pendingWidenSeq).toBe(3);

    const staleConfirmRes = await app.request(
      `/api/vault/credentials/${created.id}/widen-confirm`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ baseSeq: 2 }),
      },
    );
    expect(staleConfirmRes.status).toBe(409);
    expect(await staleConfirmRes.json()).toMatchObject({ error: 'VAULT_STALE_WIDEN_CAS' });

    const okConfirmRes = await app.request(
      `/api/vault/credentials/${created.id}/widen-confirm`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ baseSeq: 3 }),
      },
    );
    expect(okConfirmRes.status).toBe(200);
    expect(((await okConfirmRes.json()) as { lock: { seq: number } }).lock.seq).toBe(4);

    // SyncDispatcher DB discovery: never-synced vaulted entityVaultLive MUST be discovered via vaultTargets!
    const vaultTargets = await listVaultCredentialsForDispatcher(dispatcherPool);
    const discovered = await discoverStaleSnapshotsFromDb(dispatcherPool, {
      now: new Date(),
      source: 'bank_feed',
      provider: 'banco_chile',
      vaultTargets,
    });
    expect(
      discovered.some(
        (t) =>
          t.tenantId === tenantA &&
          t.legalEntityId === entityVaultLive &&
          t.credentialId === created.id,
      ),
    ).toBe(true);

    // recordSyncRunToDb persists cleanly with serializeEntityWrites: true
    const runRecord = await recordSyncRunToDb(runtimePool, {
      scope: { tenantId: tenantA, legalEntityId: entityVaultLive },
      provider: 'banco_chile',
      source: 'bank_feed',
      readiness: 'fixture_only',
      derived: { status: 'complete', reasonCode: 'COMPLETE_VERIFIED' },
      proof: {
        paginationExhausted: true,
        pagesFetched: 1,
        expectedCount: 0,
        receivedCount: 0,
        rejectedRowCount: 0,
        accountMatched: true,
        currencyMatched: true,
        windowMatched: true,
      },
      startedAt: new Date(),
      completedAt: new Date(),
    });
    expect(runRecord.id).toBeTruthy();

    // Terminal revoke -> subsequent narrow returns 409 VAULT_CREDENTIAL_REVOKED
    const revokeRes = await app.request(`/api/vault/credentials/${created.id}/revoke`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ reason: 'Test complete' }),
    });
    expect(revokeRes.status).toBe(200);

    const postRevokeNarrow = await app.request(`/api/vault/credentials/${created.id}/narrow`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        policy: {
          hosts: ['api.bancochile.cl'],
          operations: ['bank_statement_pull'],
          expiresAt: '2027-12-31T00:00:00.000Z',
        },
      }),
    });
    expect(postRevokeNarrow.status).toBe(409);
    expect(await postRevokeNarrow.json()).toMatchObject({
      error: 'VAULT_CREDENTIAL_REVOKED',
    });
  });
});
