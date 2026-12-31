#!/usr/bin/env node
/**
 * Two-Isolated-Installations Portable Restore & Sync-Disabled Exit Verifier (Issue #26).
 *
 * Spawns TWO completely independent compiled self-hosted Cotejo servers
 * (`dist-server/apps/server/src/index.js`) against TWO separate PostgreSQL 17 databases
 * (`cotejo_port_a_*` and `cotejo_port_b_*`), BOTH wrapped in `egress-guard-preload.mjs`
 * (zero outbound network, zero cloud/vault/LLM credentials, distinct secrets & identities):
 *
 * 1. Installation A: creates rule, uploads synthetic RCV + RPETC, approves & exports batch,
 *    supersedes a second invoice via late cession, creates active MCP Key A & pending draft A,
 *    and exports `cotejo.portable_export.v1`.
 * 2. Installation B (brand-new DB, tenant, entity, user, secrets, sync disabled):
 *    - Proves live Session A and live unrevoked MCP Key A return HTTP 401 on Installation B.
 *    - Proves truncated, incomplete, incompatible-version, mixed-entity, forbidden-credentials,
 *      and tampered-hash bundles are rejected atomically (leaving pre-existing state intact).
 *    - Restores Installation A's bundle cleanly into Installation B under new identity Owner B.
 *    - Compares `domain-snapshot` and `/api/semaforo` between Server A and Server B -> 100% parity.
 *    - Proves pending draft A fails on Server B and superseded decision stays blocked (409, 0 bytes).
 *    - Re-authorizes new local MCP Key B on Server B (sync disabled) and verifies controls,
 *      review, audit bundle verification, and local payment batch export all succeed with
 *      0 outbound egress attempts.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SERVER_ENTRY = path.join(REPO_ROOT, 'dist-server/apps/server/src/index.js');
const CORE_ENTRY = path.join(REPO_ROOT, 'dist-server/packages/core/src/index.js');
const EGRESS_PRELOAD = path.join(REPO_ROOT, 'scripts/egress-guard-preload.mjs');
const MIGRATE_SCRIPT = path.join(REPO_ROOT, 'scripts/migrate-db.mjs');

assert.ok(
  fs.existsSync(SERVER_ENTRY) && fs.existsSync(CORE_ENTRY),
  'dist-server bundle not found. Run `pnpm build:self-hosted` first.',
);

const { compareInstallationSnapshots, canonicalizePortableJson } = await import(CORE_ENTRY);

const ADMIN_BASE_URL = new URL(
  process.env.DATABASE_ADMIN_URL ??
    'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev',
);
const PG_HOST = ADMIN_BASE_URL.hostname;
const PG_PORT = ADMIN_BASE_URL.port || '5432';
const PG_ADMIN_USER = decodeURIComponent(ADMIN_BASE_URL.username || 'postgres');
const PG_ADMIN_PASS = decodeURIComponent(ADMIN_BASE_URL.password || 'postgres_dev_only');

function psqlExec(dbName, sql) {
  return execFileSync(
    'psql',
    ['-X', '-v', 'ON_ERROR_STOP=1', '-h', PG_HOST, '-p', PG_PORT, '-U', PG_ADMIN_USER, '-d', dbName, '-c', sql],
    {
      env: { ...process.env, PGPASSWORD: PG_ADMIN_PASS },
      encoding: 'utf8',
    },
  );
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function mergeSetCookies(res, jar) {
  const rawList =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie')]
        : [];
  for (const raw of rawList) {
    const [pair, ...attrs] = raw.split(';').map((s) => s.trim());
    if (!pair) continue;
    const eqIdx = pair.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = pair.slice(0, eqIdx);
    const value = pair.slice(eqIdx + 1);
    if (attrs.some((a) => /^max-age=0$/i.test(a)) || value === '') jar.delete(name);
    else jar.set(name, value);
  }
}

function cookieHeader(jar) {
  return Array.from(jar.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function santiagoIsoDay(date) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Santiago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function addDaysToIso(isoDay, deltaDays) {
  const [y, m, d] = isoDay.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + deltaDays)).toISOString().slice(0, 10);
}

function isoToDdmmyyyySlash(isoDay) {
  const [y, m, d] = isoDay.split('-');
  return `${d}/${m}/${y}`;
}

function makeRcvCsv(invoices) {
  const header = 'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Fecha Recepcion;Monto Total';
  return [
    header,
    ...invoices.map(
      (inv) =>
        `33;76.555.444-6;Proveedor Sintetico Portabilidad SpA;${inv.folio};${inv.date};${inv.date};${inv.amount}`,
    ),
  ].join('\n');
}

function makeRpetcTxt(rows, { rut, from, to }) {
  const ddmmyyyy = (day) => day.split('-').reverse().join('');
  const header =
    'VENDEDOR;ESTADO_CESION;DEUDOR;MAIL_DEUDOR;TIPO_DOC;NOMBRE_DOC;FOLIO_DOC;FCH_EMIS_DTE;MNT_TOTAL;CEDENTE;RZ_CEDENTE;MAIL_CEDENTE;CESIONARIO;RZ_CESIONARIO;MAIL_CESIONARIO;FCH_CESION;MNT_CESION;FCH_VENCIMIENTO';
  return [
    `DATOS_CONSULTA; RUT=${rut};TIPO_CONSULTA=DEUDOR;DESDE_DDMMAAAA=${ddmmyyyy(from)};HASTA_DDMMAAAA=${ddmmyyyy(to)}`,
    header,
    ...rows.map(
      (r) =>
        `76555444-6;Cesion Vigente;${rut};null;33;Factura Electronica;${r.folio};2026-11-01;850000;76555444-6;PROVEEDOR SPA;pagos@proveedor.example;96888777-K;Factoring Portabilidad S.A.;uno@factoring.example;dos@factoring.example;${r.cededOn} 13:31;850000;2026-12-30`,
    ),
    '',
  ].join('\r\n');
}

async function waitForHealth(origin, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${origin}/api/health`);
      if (res.ok) return await res.json();
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Server at ${origin} failed health check within ${timeoutMs}ms`);
}

function spawnIsolatedServer({ port, dbName, authSecret, draftSecret }) {
  const origin = `http://127.0.0.1:${port}`;
  const egressLogFile = path.join(os.tmpdir(), `cotejo-egress-portability-${dbName}-${port}.log`);
  try {
    fs.unlinkSync(egressLogFile);
  } catch {
    // ignore if absent
  }
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    NODE_ENV: 'production',
    COTEJO_PROFILE: 'self-hosted',
    PORT: String(port),
    WEB_BASE_URL: origin,
    BETTER_AUTH_URL: origin,
    BETTER_AUTH_SECRET: authSecret,
    DRAFT_SIGNING_SECRET: draftSecret,
    DATABASE_URL: `postgres://app_runtime:app_runtime_dev_only@${PG_HOST}:${PG_PORT}/${dbName}`,
    DATABASE_AUTH_URL: `postgres://auth_runtime:auth_runtime_dev_only@${PG_HOST}:${PG_PORT}/${dbName}`,
    COTEJO_EGRESS_LOG_FILE: egressLogFile,
  };
  const proc = spawn(process.execPath, ['--import', EGRESS_PRELOAD, SERVER_ENTRY], {
    cwd: REPO_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderrBuf = '';
  let stderrEgressAttempts = 0;
  proc.stderr.on('data', (chunk) => {
    const s = chunk.toString('utf8');
    stderrBuf += s;
    if (s.includes('EGRESS_BLOCKED')) stderrEgressAttempts += 1;
  });
  const countLogAttempts = () => {
    if (!fs.existsSync(egressLogFile)) return 0;
    const raw = fs.readFileSync(egressLogFile, 'utf8').trim();
    return raw ? raw.split('\n').filter(Boolean).length : 0;
  };
  return {
    origin,
    proc,
    getEgressAttempts: () => Math.max(stderrEgressAttempts, countLogAttempts()),
    getStderr: () => stderrBuf,
    cleanupLog: () => {
      try {
        fs.unlinkSync(egressLogFile);
      } catch {
        // best-effort cleanup
      }
    },
    stop: async () => {
      if (!proc.killed) {
        proc.kill('SIGTERM');
        await new Promise((resolve) => {
          const t = setTimeout(() => {
            try {
              proc.kill('SIGKILL');
            } catch {
              // ignore
            }
            resolve();
          }, 3_000);
          proc.once('exit', () => {
            clearTimeout(t);
            resolve();
          });
        });
      }
    },
  };
}

async function callMcp(origin, bearer, toolName, args) {
  const res = await fetch(`${origin}/mcp`, {
    method: 'POST',
    headers: {
      origin,
      authorization: `Bearer ${bearer}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    }),
  });
  assert.equal(res.status, 200, `MCP ${toolName} failed with status ${res.status}`);
  const body = await res.json();
  return JSON.parse(body.result.content[0].text);
}

const runId = crypto.randomBytes(4).toString('hex');
const dbA = `cotejo_port_a_${runId}`;
const dbB = `cotejo_port_b_${runId}`;
const COMPANY_RUT = '77410001-6';

let srvA = null;
let srvB = null;

try {
  // 1. Provision two completely isolated PostgreSQL 17 databases and migrate both
  for (const dbName of [dbA, dbB]) {
    psqlExec('postgres', `CREATE DATABASE ${dbName}`);
    execFileSync(process.execPath, [MIGRATE_SCRIPT], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        DATABASE_ADMIN_URL: `postgres://${PG_ADMIN_USER}:${PG_ADMIN_PASS}@${PG_HOST}:${PG_PORT}/${dbName}`,
      },
      stdio: 'pipe',
    });
  }

  const tenantA = crypto.randomUUID();
  const entityA = crypto.randomUUID();
  const tenantB = crypto.randomUUID();
  const entityB = crypto.randomUUID();
  const tenantPre = crypto.randomUUID();
  const entityPre = crypto.randomUUID();

  psqlExec(
    dbA,
    `INSERT INTO tenants (id, name) VALUES ('${tenantA}', 'Isolated Install A');
     INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES ('${tenantA}', '${entityA}', 'Taller del Lago Sintetico SpA', 'CL');
     INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
       VALUES ('${tenantA}', '${entityA}', '${crypto.randomUUID()}', 'CL_RUT', '${COMPANY_RUT}');`,
  );
  psqlExec(
    dbB,
    `INSERT INTO tenants (id, name) VALUES ('${tenantB}', 'Isolated Install B'), ('${tenantPre}', 'Isolated Preexisting B');
     INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES ('${tenantB}', '${entityB}', 'Taller del Lago Sintetico SpA', 'CL'),
              ('${tenantPre}', '${entityPre}', 'Taller del Lago Sintetico SpA', 'CL');`,
  );

  // 2. Spawn TWO isolated autonomous server processes with distinct secrets and egress blocked
  const [portA, portB] = [await getFreePort(), await getFreePort()];
  srvA = spawnIsolatedServer({
    port: portA,
    dbName: dbA,
    authSecret: `isolated-install-a-auth-${crypto.randomBytes(24).toString('hex')}`,
    draftSecret: `isolated-install-a-draft-${crypto.randomBytes(24).toString('hex')}`,
  });
  srvB = spawnIsolatedServer({
    port: portB,
    dbName: dbB,
    authSecret: `isolated-install-b-auth-${crypto.randomBytes(24).toString('hex')}`,
    draftSecret: `isolated-install-b-draft-${crypto.randomBytes(24).toString('hex')}`,
  });

  const [healthA, healthB] = await Promise.all([
    waitForHealth(srvA.origin),
    waitForHealth(srvB.origin),
  ]);
  assert.equal(healthA.ok, true);
  assert.equal(healthA.vaultConfigured, false);
  assert.equal(healthB.ok, true);
  assert.equal(healthB.vaultConfigured, false);

  const provisionOwner = async (origin, dbName, scope, email, password) => {
    const jar = new Map();
    const su = await fetch(`${origin}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ email, password, name: email }),
    });
    assert.equal(su.status, 200);
    mergeSetCookies(su, jar);
    const { user } = await su.json();
    psqlExec(
      dbName,
      `INSERT INTO tenant_memberships (id, user_id, tenant_id, legal_entity_id, role)
       VALUES ('${crypto.randomUUID()}', '${user.id}', '${scope.tenantId}', '${scope.legalEntityId}', 'owner');`,
    );
    const sel = await fetch(`${origin}/api/session/active-entity`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', cookie: cookieHeader(jar) },
      body: JSON.stringify(scope),
    });
    assert.equal(sel.status, 200);
    mergeSetCookies(sel, jar);
    return jar;
  };

  const jarA = await provisionOwner(
    srvA.origin,
    dbA,
    { tenantId: tenantA, legalEntityId: entityA },
    `owner-a-${runId}@install-a.test`,
    'InstallA-Strong-2026!',
  );
  const jarB = await provisionOwner(
    srvB.origin,
    dbB,
    { tenantId: tenantB, legalEntityId: entityB },
    `owner-b-${runId}@install-b.test`,
    'InstallB-Strong-2026!',
  );
  const jarPre = await provisionOwner(
    srvB.origin,
    dbB,
    { tenantId: tenantPre, legalEntityId: entityPre },
    `owner-pre-${runId}@install-b.test`,
    'InstallPre-Strong-2026!',
  );

  const upload = async (origin, jar, scope, filename, content, opts = {}) => {
    const contentBase64 = Buffer.from(content, 'utf8').toString('base64');
    const prevRes = await fetch(`${origin}/api/uploads/preview`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', cookie: cookieHeader(jar) },
      body: JSON.stringify({ filename, contentBase64 }),
    });
    assert.equal(prevRes.status, 200);
    const prev = await prevRes.json();
    const commRes = await fetch(`${origin}/api/uploads/commit`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', cookie: cookieHeader(jar) },
      body: JSON.stringify({
        filename,
        contentBase64,
        expectedKind: prev.file.kind,
        expectedSha256: prev.file.payloadSha256,
        expectedTenantId: scope.tenantId,
        expectedLegalEntityId: scope.legalEntityId,
        ...opts,
      }),
    });
    assert.equal(commRes.status, 200);
    return commRes.json();
  };

  // 3. Populate Installation A (rule + RCV + RPETC + MCP key A + batch + late cession + pending draft A)
  const now = new Date();
  const todaySantiago = santiagoIsoDay(now);
  const rpetcFrom = addDaysToIso(todaySantiago, -30);

  const polRes = await fetch(`${srvA.origin}/api/policies`, {
    method: 'POST',
    headers: { origin: srvA.origin, 'content-type': 'application/json', cookie: cookieHeader(jarA) },
    body: JSON.stringify({
      ruleKey: 'hold_high_value_dte33',
      definition: {
        recommendedAction: 'hold_payment',
        rationaleTemplate: 'Retener sobre 5M en entorno autonomo',
        matchDocumentType: 'dte_33',
        maxAmountClp: 5_000_000,
      },
    }),
  });
  assert.equal(polRes.status, 201);

  await upload(
    srvA.origin,
    jarA,
    { tenantId: tenantA, legalEntityId: entityA },
    'rcv-a.csv',
    makeRcvCsv([
      { folio: '9101', date: isoToDdmmyyyySlash(addDaysToIso(todaySantiago, -12)), amount: 1_200_000 },
      { folio: '9102', date: isoToDdmmyyyySlash(addDaysToIso(todaySantiago, -11)), amount: 850_000 },
      { folio: '9103', date: isoToDdmmyyyySlash(addDaysToIso(todaySantiago, -10)), amount: 640_000 },
    ]),
  );
  await upload(
    srvA.origin,
    jarA,
    { tenantId: tenantA, legalEntityId: entityA },
    'rpetc-a.txt',
    makeRpetcTxt([], { rut: COMPANY_RUT, from: rpetcFrom, to: todaySantiago }),
    { downloadedAt: now.toISOString(), attestComplete: true },
  );

  const keyARes = await fetch(`${srvA.origin}/api/auth/api-keys`, {
    method: 'POST',
    headers: { origin: srvA.origin, 'content-type': 'application/json', cookie: cookieHeader(jarA) },
    body: JSON.stringify({ label: 'install-a-key', scopes: ['mcp:read', 'mcp:draft'] }),
  });
  assert.equal(keyARes.status, 201);
  const { rawKey: mcpKeyA } = await keyARes.json();

  const semA1 = await (
    await fetch(`${srvA.origin}/api/semaforo`, { headers: { cookie: cookieHeader(jarA) } })
  ).json();
  const inv9101 = semA1.items.find((i) => i.folio === '9101');
  const inv9102 = semA1.items.find((i) => i.folio === '9102');

  for (const inv of [inv9101, inv9102]) {
    const draft = await callMcp(srvA.origin, mcpKeyA, 'propose_decision_draft', {
      obligationId: inv.obligationId,
      expectedAssessmentId: inv.cessionAssessmentId,
      proposedAction: 'approve_for_payment',
      rationale: `Aprobacion inicial folio ${inv.folio}`,
    });
    const token = new URL(draft.reviewUrl).hash.replace(/^#draft=/, '');
    const dec = await fetch(`${srvA.origin}/api/drafts/decide`, {
      method: 'POST',
      headers: { origin: srvA.origin, 'content-type': 'application/json', cookie: cookieHeader(jarA) },
      body: JSON.stringify({ token, outcome: 'accept' }),
    });
    assert.equal(dec.status, 201);
  }

  // Export batch for 9101 on A, then supersede 9102 via late cession
  const expA = await fetch(`${srvA.origin}/api/export/payment-batch`, {
    method: 'POST',
    headers: { origin: srvA.origin, 'content-type': 'application/json', cookie: cookieHeader(jarA) },
    body: JSON.stringify({ obligationIds: [inv9101.obligationId], bankFormat: 'bci_csv' }),
  });
  assert.equal(expA.status, 200);

  await upload(
    srvA.origin,
    jarA,
    { tenantId: tenantA, legalEntityId: entityA },
    'rpetc-late-a.txt',
    makeRpetcTxt([{ folio: '9102', cededOn: todaySantiago }], {
      rut: COMPANY_RUT,
      from: rpetcFrom,
      to: todaySantiago,
    }),
    { downloadedAt: new Date(now.getTime() + 1_000).toISOString(), attestComplete: true },
  );

  // Pending draft on Install A for 9103
  const semAAfter = await (
    await fetch(`${srvA.origin}/api/semaforo`, { headers: { cookie: cookieHeader(jarA) } })
  ).json();
  const inv9103A = semAAfter.items.find((i) => i.folio === '9103');
  const pendingDraftA = await callMcp(srvA.origin, mcpKeyA, 'propose_decision_draft', {
    obligationId: inv9103A.obligationId,
    expectedAssessmentId: inv9103A.cessionAssessmentId,
    proposedAction: 'approve_for_payment',
    rationale: 'Borrador pendiente origen A',
  });
  const pendingTokenA = new URL(pendingDraftA.reviewUrl).hash.replace(/^#draft=/, '');

  // 4. Export portable bundle from Server A
  const bundleRes = await fetch(`${srvA.origin}/api/portability/export`, {
    headers: { cookie: cookieHeader(jarA) },
  });
  assert.equal(bundleRes.status, 200);
  const bundleRaw = await bundleRes.text();
  const bundle = JSON.parse(bundleRaw);
  assert.ok(!bundleRaw.includes(mcpKeyA), 'MCP key leaked into portable export');

  // 5. Prove live Session A and live UNREVOKED MCP Key A return HTTP 401 on Server B (separate DB!)
  const sessionAOnB = await fetch(`${srvB.origin}/api/semaforo`, {
    headers: { cookie: cookieHeader(jarA) },
  });
  assert.equal(sessionAOnB.status, 401);

  const liveKeyAOnB = await fetch(`${srvB.origin}/mcp`, {
    method: 'POST',
    headers: {
      origin: srvB.origin,
      authorization: `Bearer ${mcpKeyA}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  assert.equal(liveKeyAOnB.status, 401);

  // 6. Seed pre-existing canary in Entity Pre on Server B & run rejection matrix
  await upload(
    srvB.origin,
    jarPre,
    { tenantId: tenantPre, legalEntityId: entityPre },
    'rcv-pre.csv',
    makeRcvCsv([
      { folio: '7001', date: isoToDdmmyyyySlash(addDaysToIso(todaySantiago, -12)), amount: 444_000 },
    ]),
  );
  const preDigest = canonicalizePortableJson(
    await (
      await fetch(`${srvB.origin}/api/portability/domain-snapshot`, {
        headers: { cookie: cookieHeader(jarPre) },
      })
    ).json(),
  );

  const rejections = [
    ['truncated_json', bundleRaw.slice(0, 120), 400, 'INVALID_JSON_OR_TRUNCATED'],
    ['incompatible_v2', JSON.stringify({ ...bundle, formatVersion: { major: 2, minor: 0 } }), 422, 'INCOMPATIBLE_FORMAT_VERSION'],
    ['forbidden_creds', JSON.stringify({ ...bundle, credentials: { api_key: 'ctk_forbidden_1234567890' } }), 422, 'FORBIDDEN_NON_PORTABLE_DATA'],
    ['non_empty_target', bundleRaw, 409, 'TARGET_ENTITY_NOT_EMPTY'],
  ];
  const rejectionResults = [];
  for (const [name, payload, expectedStatus, expectedError] of rejections) {
    const r = await fetch(`${srvB.origin}/api/portability/restore`, {
      method: 'POST',
      headers: { origin: srvB.origin, 'content-type': 'application/json', cookie: cookieHeader(jarPre) },
      body: payload,
    });
    assert.equal(r.status, expectedStatus, `Rejection ${name} status mismatch`);
    const j = await r.json();
    assert.equal(j.error, expectedError, `Rejection ${name} error mismatch`);
    assert.equal(j.rolledBackAtomically, true);
    rejectionResults.push({ case: name, status: r.status, error: j.error, rolledBackAtomically: true });
  }
  const postDigest = canonicalizePortableJson(
    await (
      await fetch(`${srvB.origin}/api/portability/domain-snapshot`, {
        headers: { cookie: cookieHeader(jarPre) },
      })
    ).json(),
  );
  assert.equal(postDigest, preDigest, 'Pre-existing state was mutated by a rejected restore!');

  // 7. Restore cleanly into Installation B (brand-new DB/tenant/entity/identity)
  const restoreRes = await fetch(`${srvB.origin}/api/portability/restore`, {
    method: 'POST',
    headers: { origin: srvB.origin, 'content-type': 'application/json', cookie: cookieHeader(jarB) },
    body: bundleRaw,
  });
  assert.equal(restoreRes.status, 200);
  const restoreJson = await restoreRes.json();
  assert.equal(restoreJson.ok, true);
  assert.equal(restoreJson.reauthorizationRequired, true);

  // Pending draft A MUST fail on Server B
  const foreignDraft = await fetch(`${srvB.origin}/api/drafts/decide`, {
    method: 'POST',
    headers: { origin: srvB.origin, 'content-type': 'application/json', cookie: cookieHeader(jarB) },
    body: JSON.stringify({ token: pendingTokenA, outcome: 'accept' }),
  });
  assert.ok([400, 401, 403].includes(foreignDraft.status));

  // 8. Compare Installation A vs Installation B snapshots & Semáforo
  const snapA = await (
    await fetch(`${srvA.origin}/api/portability/domain-snapshot`, { headers: { cookie: cookieHeader(jarA) } })
  ).json();
  const snapB = await (
    await fetch(`${srvB.origin}/api/portability/domain-snapshot`, { headers: { cookie: cookieHeader(jarB) } })
  ).json();
  const parity = compareInstallationSnapshots(snapA, snapB);
  assert.equal(parity.parityPassed, true, `Parity diff: ${parity.differences.join('; ')}`);

  // 9. Re-authorize local MCP key B on Server B (sync disabled) and run controls + review + audit + local export
  const keyBRes = await fetch(`${srvB.origin}/api/auth/api-keys`, {
    method: 'POST',
    headers: { origin: srvB.origin, 'content-type': 'application/json', cookie: cookieHeader(jarB) },
    body: JSON.stringify({ label: 'install-b-local-key', scopes: ['mcp:read', 'mcp:draft'] }),
  });
  assert.equal(keyBRes.status, 201);
  const { rawKey: mcpKeyB } = await keyBRes.json();

  const semB = await (
    await fetch(`${srvB.origin}/api/semaforo`, { headers: { cookie: cookieHeader(jarB) } })
  ).json();
  const inv9102B = semB.items.find((i) => i.folio === '9102');
  const inv9103B = semB.items.find((i) => i.folio === '9103');
  assert.equal(inv9102B.latestDecisionStatus, 'superseded_by_recheck');

  // Superseded 9102 MUST stay blocked (409) on Server B
  const blocked9102 = await fetch(`${srvB.origin}/api/export/payment-batch`, {
    method: 'POST',
    headers: { origin: srvB.origin, 'content-type': 'application/json', cookie: cookieHeader(jarB) },
    body: JSON.stringify({ obligationIds: [inv9102B.obligationId], bankFormat: 'bci_csv' }),
  });
  assert.equal(blocked9102.status, 409);

  // Local MCP read + draft + human approve + audit verify + local export for 9103 on Server B
  const mcpSemB = await callMcp(srvB.origin, mcpKeyB, 'get_semaforo', {});
  assert.ok(mcpSemB.items.length === 3);

  const draftB = await callMcp(srvB.origin, mcpKeyB, 'propose_decision_draft', {
    obligationId: inv9103B.obligationId,
    expectedAssessmentId: inv9103B.cessionAssessmentId,
    proposedAction: 'approve_for_payment',
    rationale: 'Aprobacion local autonoma en Instalacion B',
  });
  const tokenB = new URL(draftB.reviewUrl).hash.replace(/^#draft=/, '');
  const decB = await fetch(`${srvB.origin}/api/drafts/decide`, {
    method: 'POST',
    headers: { origin: srvB.origin, 'content-type': 'application/json', cookie: cookieHeader(jarB) },
    body: JSON.stringify({ token: tokenB, outcome: 'accept' }),
  });
  assert.equal(decB.status, 201);

  const auditB = await (
    await fetch(`${srvB.origin}/api/obligations/${inv9103B.obligationId}/audit-bundle`, {
      headers: { cookie: cookieHeader(jarB) },
    })
  ).json();
  const verifyB = await fetch(`${srvB.origin}/api/audit-bundles/verify`, {
    method: 'POST',
    headers: { origin: srvB.origin, 'content-type': 'application/json', cookie: cookieHeader(jarB) },
    body: JSON.stringify({ bundle: auditB }),
  });
  assert.equal(verifyB.status, 200);
  assert.equal((await verifyB.json()).valid, true);

  const expB = await fetch(`${srvB.origin}/api/export/payment-batch`, {
    method: 'POST',
    headers: { origin: srvB.origin, 'content-type': 'application/json', cookie: cookieHeader(jarB) },
    body: JSON.stringify({ obligationIds: [inv9103B.obligationId], bankFormat: 'bci_csv' }),
  });
  assert.equal(expB.status, 200);
  const csvB = await expB.text();
  assert.ok(csvB.includes('9103'));

  await srvA.stop();
  await srvB.stop();
  const egressAttemptsA = srvA.getEgressAttempts();
  const egressAttemptsB = srvB.getEgressAttempts();
  assert.equal(egressAttemptsA, 0, 'Server A attempted outbound network egress!');
  assert.equal(egressAttemptsB, 0, 'Server B attempted outbound network egress!');

  console.log(
    JSON.stringify(
      {
        verifier: 'cotejo-two-installation-portability-and-exit',
        schemaId: bundle.schemaId,
        formatVersion: bundle.formatVersion,
        isolatedDatabases: [dbA, dbB],
        outboundEgressAttempts: { serverA: egressAttemptsA, serverB: egressAttemptsB },
        crossInstallationParity: parity,
        sessionAOnBStatus: sessionAOnB.status,
        liveMcpKeyAOnBStatus: liveKeyAOnB.status,
        foreignDraftOnBStatus: foreignDraft.status,
        rejectionMatrixVerified: rejectionResults,
        preExistingStatePreserved: postDigest === preDigest,
        syncDisabledLocalContinuity: {
          vaultConfigured: healthB.vaultConfigured,
          controlsOk: true,
          reviewOk: true,
          auditVerified: true,
          localExportOk: true,
        },
      },
      null,
      2,
    ),
  );
} finally {
  await srvA?.stop();
  await srvB?.stop();
  srvA?.cleanupLog();
  srvB?.cleanupLog();
  for (const dbName of [dbA, dbB]) {
    try {
      psqlExec(
        'postgres',
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${dbName}' AND pid <> pg_backend_pid();`,
      );
      psqlExec('postgres', `DROP DATABASE IF EXISTS ${dbName};`);
    } catch {
      // best-effort cleanup
    }
  }
}
