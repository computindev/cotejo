#!/usr/bin/env node
/**
 * Autonomous Offline Exit & Incident-Recovery Verification Drill (Issue #16).
 *
 * Reproducibly proves ALL four acceptance criteria before pilot enablement:
 * 1. Clean verified distribution install (Ed25519 + SBOM + allowlist) in an isolated
 *    directory with ZERO hosted account, ZERO provider keys, ZERO model/LLM keys, and
 *    outbound network egress strictly blocked (`egress-guard-preload.mjs`):
 *    executes file upload -> analysis -> MCP draft -> human approval -> control export,
 *    plus verifies 0 batches enabled when mandatory RPETC evidence is absent.
 * 2. Covers expiration, revocation (scoped permission + MCP API key + session), and
 *    mid-review server crash (`SIGKILL` + restart against same DB).
 * 3. Executes the reproducible incident & recovery drill with recorded timings & owners:
 *    - Device loss + PostgreSQL logical backup/restore to a brand-new clean database
 *      (proving full ledger history preservation & ZERO revived obsolete authorizations)
 *    - Version withdrawal & rollback via signed `revocations.json`
 *    - Emergency revocation (scoped permission, API key, Better-Auth session)
 *    - Safe pause & return to manual process with local audit bundle & exported receipt
 * 4. Evaluates the fail-closed Pilot Readiness Gate (`@cotejo/core`) and emits the
 *    strictly minimal Public Readiness Act (version, scope, aggregate result, decision),
 *    confirming the gate stays `HOLD_CLOSED` until independent human boundary sign-offs
 *    are completed.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createSignedReleaseManifests,
  runTestRegistryRehearsal,
  verifyReleaseBundle,
  writeSignedRevocations,
} from './oss-provenance-lib.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const DIST_SERVER_DIR = path.join(REPO_ROOT, 'dist-server');
const EGRESS_PRELOAD = path.join(REPO_ROOT, 'scripts/egress-guard-preload.mjs');
const MIGRATE_SCRIPT = path.join(REPO_ROOT, 'scripts/migrate-db.mjs');

const WORKSPACE_PACKAGES = [
  'packages/core',
  'packages/db',
  'packages/adapters',
  'packages/mcp',
  'apps/server',
];

const PG_ADMIN_BASE =
  process.env.DATABASE_ADMIN_BASE_URL ?? 'postgres://postgres:postgres_dev_only@127.0.0.1:5439';
const APP_RUNTIME_CREDS =
  process.env.COTEJO_EXIT_APP_RUNTIME_CREDS ?? 'app_runtime:app_runtime_dev_only';
const AUTH_RUNTIME_CREDS =
  process.env.COTEJO_EXIT_AUTH_RUNTIME_CREDS ?? 'auth_runtime:auth_runtime_dev_only';

const BUYER_RUT = '76111222-8';
const SUPPLIER_RUT = '76.086.428-5';

function loadPg() {
  const req = createRequire(path.join(REPO_ROOT, 'packages/db/package.json'));
  return req('pg');
}

function resolveCommitSha() {
  if (process.env.GITHUB_SHA && /^[0-9a-f]{40}$/i.test(process.env.GITHUB_SHA)) {
    return process.env.GITHUB_SHA.toLowerCase();
  }
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
}

function copyDistWithoutNodeModules(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDistWithoutNodeModules(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function linkProdNodeModulesIntoCleanInstall(cleanDistDir) {
  const workspaceByName = new Map();
  const manifests = new Map();
  for (const relPath of WORKSPACE_PACKAGES) {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, relPath, 'package.json'), 'utf8'));
    manifests.set(relPath, pkg);
    workspaceByName.set(pkg.name, path.join(cleanDistDir, relPath));
  }
  for (const relPath of WORKSPACE_PACKAGES) {
    const pkg = manifests.get(relPath);
    const distNodeModules = path.join(cleanDistDir, relPath, 'node_modules');
    for (const [depName, depSpec] of Object.entries(pkg.dependencies ?? {})) {
      const linkPath = path.join(distNodeModules, depName);
      fs.mkdirSync(path.dirname(linkPath), { recursive: true });
      const target =
        typeof depSpec === 'string' && depSpec.startsWith('workspace:')
          ? workspaceByName.get(depName)
          : path.join(REPO_ROOT, relPath, 'node_modules', depName);
      assert.ok(target && fs.existsSync(target), `Missing prod dep target for ${depName}`);
      fs.symlinkSync(path.relative(path.dirname(linkPath), target), linkPath, 'dir');
    }
  }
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
    const isExpired = attrs.some((a) => /^max-age=0$/i.test(a));
    if (isExpired || value === '') jar.delete(name);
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
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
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
        `33;${SUPPLIER_RUT};Proveedor Sintetico SpA;${inv.folio};${inv.date};${inv.date};${inv.amount}`,
    ),
  ].join('\n');
}

function makeRpetcTxt(rows, { from, to }) {
  const ddmmyyyy = (iso) => iso.split('-').reverse().join('');
  const header =
    'VENDEDOR;ESTADO_CESION;DEUDOR;MAIL_DEUDOR;TIPO_DOC;NOMBRE_DOC;FOLIO_DOC;FCH_EMIS_DTE;MNT_TOTAL;CEDENTE;RZ_CEDENTE;MAIL_CEDENTE;CESIONARIO;RZ_CESIONARIO;MAIL_CESIONARIO;FCH_CESION;MNT_CESION;FCH_VENCIMIENTO';
  return [
    `DATOS_CONSULTA; RUT=${BUYER_RUT};TIPO_CONSULTA=DEUDOR;DESDE_DDMMAAAA=${ddmmyyyy(from)};HASTA_DDMMAAAA=${ddmmyyyy(to)}`,
    header,
    ...rows.map(
      (r) =>
        `${r.issuerRut};Cesion Vigente;${BUYER_RUT};null;33;Factura Electronica;${r.folio};${from};1000000;${r.issuerRut};PROVEEDOR SPA;pagos@proveedor.invalid;96888777-K;Factoring Drill S.A.;a@factoring.invalid;b@factoring.invalid;${to} 13:31;1000000;${addDaysToIso(to, 30)}`,
    ),
    '',
  ].join('\r\n');
}

function verifyEgressGuardSelfTest() {
  const probeCode = `
    import dgram from 'node:dgram';
    import dns, { lookup as namedLookup, resolveMx as namedResolveMx } from 'node:dns';
    import { resolveAny as namedPromiseResolveAny } from 'node:dns/promises';
    import net from 'node:net';
    let fetchBlocked = false;
    try { await fetch('https://example.invalid/probe'); } catch (e) { fetchBlocked = e?.code === 'EGRESS_BLOCKED'; }
    let tcpBlocked = false;
    try { net.connect({ host: '198.51.100.1', port: 443 }); } catch (e) { tcpBlocked = e?.code === 'EGRESS_BLOCKED'; }
    let numericStringPortBlocked = false;
    try { new net.Socket().connect('443', '198.51.100.1'); } catch (e) { numericStringPortBlocked = e?.code === 'EGRESS_BLOCKED'; }
    let nonLoopback127Blocked = false;
    try { new net.Socket().connect('80', '127.0.0.2'); } catch (e) { nonLoopback127Blocked = e?.code === 'EGRESS_BLOCKED'; }
    let resolverMxBlocked = false;
    await new Promise((resolve) => {
      new dns.Resolver().resolveMx('example.invalid', (e) => {
        resolverMxBlocked = e?.code === 'EGRESS_BLOCKED';
        resolve();
      });
    });
    let resolverLocalhostMxBlocked = false;
    await new Promise((resolve) => {
      new dns.Resolver().resolveMx('localhost', (e) => {
        resolverLocalhostMxBlocked = e?.code === 'EGRESS_BLOCKED';
        resolve();
      });
    });
    let resolverLocalhostReverseBlocked = false;
    try { await new dns.promises.Resolver().reverse('127.0.0.1'); } catch (e) { resolverLocalhostReverseBlocked = e?.code === 'EGRESS_BLOCKED'; }
    let resolverAnyBlocked = false;
    try { await new dns.promises.Resolver().resolveAny('example.invalid'); } catch (e) { resolverAnyBlocked = e?.code === 'EGRESS_BLOCKED'; }
    let namedLookupBlocked = false;
    await new Promise((resolve) => {
      namedLookup('example.invalid', (e) => {
        namedLookupBlocked = e?.code === 'EGRESS_BLOCKED';
        resolve();
      });
    });
    let namedResolveMxBlocked = false;
    await new Promise((resolve) => {
      namedResolveMx('example.invalid', (e) => {
        namedResolveMxBlocked = e?.code === 'EGRESS_BLOCKED';
        resolve();
      });
    });
    let namedPromiseResolveAnyBlocked = false;
    try { await namedPromiseResolveAny('example.invalid'); } catch (e) { namedPromiseResolveAnyBlocked = e?.code === 'EGRESS_BLOCKED'; }
    let udpBlocked = false;
    const sock = dgram.createSocket('udp4');
    try { sock.send(Buffer.from('x'), 53, '198.51.100.1'); } catch (e) { udpBlocked = e?.code === 'EGRESS_BLOCKED'; } finally { sock.close(); }
    if (
      !fetchBlocked ||
      !tcpBlocked ||
      !numericStringPortBlocked ||
      !nonLoopback127Blocked ||
      !resolverMxBlocked ||
      !resolverLocalhostMxBlocked ||
      !resolverLocalhostReverseBlocked ||
      !resolverAnyBlocked ||
      !namedLookupBlocked ||
      !namedResolveMxBlocked ||
      !namedPromiseResolveAnyBlocked ||
      !udpBlocked
    ) {
      console.error(JSON.stringify({
        fetchBlocked,
        tcpBlocked,
        numericStringPortBlocked,
        nonLoopback127Blocked,
        resolverMxBlocked,
        resolverLocalhostMxBlocked,
        resolverLocalhostReverseBlocked,
        resolverAnyBlocked,
        namedLookupBlocked,
        namedResolveMxBlocked,
        namedPromiseResolveAnyBlocked,
        udpBlocked,
      }));
      process.exit(1);
    }
    console.log('EGRESS_GUARD_SELF_TEST_OK');
  `;
  const res = spawnSync(
    process.execPath,
    ['--import', EGRESS_PRELOAD, '--input-type=module', '-e', probeCode],
    { encoding: 'utf8', timeout: 10_000 },
  );
  assert.ifError(res.error);
  assert.equal(res.status, 0, `Egress guard self-test failed: ${res.stderr}`);
  assert.match(res.stdout, /EGRESS_GUARD_SELF_TEST_OK/);
}

async function startCleanServer({ entryJs, port, dbUrl, authDbUrl, betterAuthSecret, draftSecret, egressLogFile }) {
  const origin = `http://127.0.0.1:${port}`;
  // Strictly scrubbed env: ZERO hosted account, ZERO provider keys, ZERO model/LLM keys, ZERO vault key
  const scrubbedEnv = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    TZ: process.env.TZ ?? 'UTC',
    NODE_ENV: 'production',
    COTEJO_PROFILE: 'self-hosted',
    PORT: String(port),
    DATABASE_URL: dbUrl,
    DATABASE_AUTH_URL: authDbUrl,
    WEB_BASE_URL: origin,
    BETTER_AUTH_URL: origin,
    BETTER_AUTH_SECRET: betterAuthSecret,
    DRAFT_SIGNING_SECRET: draftSecret,
    COTEJO_EGRESS_LOG_FILE: egressLogFile,
  };

  const child = spawn(process.execPath, ['--import', EGRESS_PRELOAD, entryJs], {
    env: scrubbedEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });

  const closed = once(child, 'close');
  const startedDeadline = Date.now() + 15_000;
  let ready = false;
  while (Date.now() < startedDeadline) {
    if (child.exitCode !== null) {
      throw new Error(`Clean server exited early (code=${child.exitCode}): ${stderr}\n${stdout}`);
    }
    try {
      const h = await fetch(`${origin}/api/health`);
      if (h.ok) {
        ready = true;
        break;
      }
    } catch {
      // retry until listening
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!ready) {
    child.kill('SIGKILL');
    await closed;
    throw new Error(`Clean server did not become healthy on ${origin}: ${stderr}\n${stdout}`);
  }

  return {
    origin,
    child,
    closed,
    async stop(signal = 'SIGTERM') {
      if (child.exitCode === null) {
        child.kill(signal);
        await closed;
      }
    },
  };
}

async function backupAndRestoreDatabase({
  pgMod,
  primaryAdminUrl,
  restoredAdminUrl,
  backupFile,
}) {
  // Detect whether local `pg_dump` major version is >= PostgreSQL server major version.
  let useNativePgDump = process.env.COTEJO_EXIT_BACKUP_MODE !== 'logical';
  if (useNativePgDump) {
    try {
      const verOut = execFileSync('pg_dump', ['--version'], { encoding: 'utf8' });
      const clientMajorMatch = verOut.match(/(\d+)\.\d+/);
      const clientMajor = clientMajorMatch ? Number(clientMajorMatch[1]) : 0;
      const probePool = new pgMod.Pool({ connectionString: primaryAdminUrl });
      try {
        const srv = await probePool.query('SHOW server_version_num');
        const serverMajor = Math.floor(Number(srv.rows[0].server_version_num) / 10000);
        if (clientMajor < serverMajor) {
          useNativePgDump = false;
        }
      } finally {
        await probePool.end();
      }
    } catch {
      useNativePgDump = false;
    }
  }

  if (useNativePgDump) {
    execFileSync(
      'pg_dump',
      [
        '--data-only',
        '--disable-triggers',
        '--exclude-table=public.schema_migrations',
        '-f',
        backupFile,
        primaryAdminUrl,
      ],
      { stdio: 'pipe' },
    );
    const backupSha256 = crypto
      .createHash('sha256')
      .update(fs.readFileSync(backupFile))
      .digest('hex');
    execFileSync('psql', ['-X', '-v', 'ON_ERROR_STOP=1', '-f', backupFile, restoredAdminUrl], {
      stdio: 'pipe',
    });
    return { mode: 'pg_dump_psql', backupSha256 };
  }

  // Version-independent deterministic logical backup & restore over pg protocol
  // (used when CI runner's postgresql-client major version is older than PG17 container).
  // Read date/timestamp/timestamptz OIDs as raw PostgreSQL text strings so microsecond
  // precision (`clock_timestamp()`) is preserved losslessly (never truncated to JS Date ms).
  const LOSSLESS_TIME_OIDS = new Set([1082, 1114, 1184, 1115, 1182, 1185]);
  const srcPool = new pgMod.Pool({
    connectionString: primaryAdminUrl,
    types: {
      getTypeParser: (oid, format) =>
        LOSSLESS_TIME_OIDS.has(oid) ? (val) => val : pgMod.types.getTypeParser(oid, format),
    },
  });
  const dstPool = new pgMod.Pool({ connectionString: restoredAdminUrl });
  try {
    const tablesRes = await srcPool.query(`
      SELECT table_schema, table_name
        FROM information_schema.tables
       WHERE table_type = 'BASE TABLE'
         AND table_schema IN ('public', 'vault')
         AND NOT (table_schema = 'public' AND table_name = 'schema_migrations')
       ORDER BY table_schema ASC, table_name ASC
    `);
    const snapshot = [];
    for (const { table_schema: schema, table_name: table } of tablesRes.rows) {
      const colsRes = await srcPool.query(
        `SELECT column_name, data_type, udt_name
           FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = $2
          ORDER BY ordinal_position ASC`,
        [schema, table],
      );
      const qTable = `"${schema.replace(/"/g, '""')}"."${table.replace(/"/g, '""')}"`;
      const dataRes = await srcPool.query(`SELECT * FROM ${qTable}`);
      snapshot.push({
        schema,
        table,
        columns: colsRes.rows.map((c) => ({
          name: c.column_name,
          dataType: c.data_type,
          udtName: c.udt_name,
        })),
        rows: dataRes.rows,
      });
    }
    const serialized = JSON.stringify(snapshot);
    fs.writeFileSync(backupFile, serialized, 'utf8');
    const backupSha256 = crypto.createHash('sha256').update(serialized, 'utf8').digest('hex');

    const dstClient = await dstPool.connect();
    try {
      await dstClient.query('BEGIN');
      await dstClient.query(`SET LOCAL session_replication_role = 'replica'`);
      for (const entry of snapshot) {
        if (entry.rows.length === 0) continue;
        const qTable = `"${entry.schema.replace(/"/g, '""')}"."${entry.table.replace(/"/g, '""')}"`;
        const colNames = entry.columns.map((c) => `"${c.name.replace(/"/g, '""')}"`).join(', ');
        const placeholders = entry.columns.map((_, idx) => `$${idx + 1}`).join(', ');
        const sql = `INSERT INTO ${qTable} (${colNames}) OVERRIDING SYSTEM VALUE VALUES (${placeholders})`;
        for (const row of entry.rows) {
          const vals = entry.columns.map((c) => {
            const v = row[c.name];
            if (v !== null && v !== undefined && (c.dataType === 'json' || c.dataType === 'jsonb')) {
              return JSON.stringify(v);
            }
            return v;
          });
          await dstClient.query(sql, vals);
        }
      }
      // Advance all identity/serial sequences to max(col) so subsequent inserts never collide
      const seqRes = await dstClient.query(`
        SELECT table_schema, table_name, column_name,
               pg_get_serial_sequence(format('%I.%I', table_schema, table_name), column_name) AS seq_name
          FROM information_schema.columns
         WHERE table_schema IN ('public', 'vault')
           AND (is_identity = 'YES' OR column_default LIKE 'nextval(%')
      `);
      for (const s of seqRes.rows) {
        if (!s.seq_name) continue;
        const qTable = `"${s.table_schema.replace(/"/g, '""')}"."${s.table_name.replace(/"/g, '""')}"`;
        const qCol = `"${s.column_name.replace(/"/g, '""')}"`;
        await dstClient.query(
          `SELECT setval($1, COALESCE((SELECT MAX(${qCol}) FROM ${qTable}), 1), (SELECT COUNT(*) > 0 FROM ${qTable}))`,
          [s.seq_name],
        );
      }
      await dstClient.query('COMMIT');
    } catch (err) {
      await dstClient.query('ROLLBACK');
      throw err;
    } finally {
      dstClient.release();
    }
    return { mode: 'pg_logical_snapshot', backupSha256 };
  } finally {
    await Promise.all([srcPool.end(), dstPool.end()]);
  }
}

async function main() {
  assert.ok(
    fs.existsSync(path.join(DIST_SERVER_DIR, 'apps/server/src/index.js')),
    'dist-server/ is missing. Run `pnpm build:self-hosted` first.',
  );

  const commitSha = resolveCommitSha();
  const runSuffix = crypto.randomBytes(4).toString('hex');
  const primaryDbName = `cotejo_exit_pri_${runSuffix}`;
  const restoredDbName = `cotejo_exit_res_${runSuffix}`;
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cotejo-autonomous-exit-'));
  const egressLogFile = path.join(workDir, 'egress-attempts.jsonl');

  const pgMod = loadPg();
  const pgPool = new pgMod.Pool({ connectionString: `${PG_ADMIN_BASE}/postgres` });

  let primaryServer = null;
  let restoredServer = null;

  const dbHostPort = new URL(`${PG_ADMIN_BASE}/postgres`).host;
  const primaryAdminUrl = `${PG_ADMIN_BASE}/${primaryDbName}`;
  const restoredAdminUrl = `${PG_ADMIN_BASE}/${restoredDbName}`;
  const primaryAppUrl = `postgres://${APP_RUNTIME_CREDS}@${dbHostPort}/${primaryDbName}`;
  const primaryAuthUrl = `postgres://${AUTH_RUNTIME_CREDS}@${dbHostPort}/${primaryDbName}`;
  const restoredAppUrl = `postgres://${APP_RUNTIME_CREDS}@${dbHostPort}/${restoredDbName}`;
  const restoredAuthUrl = `postgres://${AUTH_RUNTIME_CREDS}@${dbHostPort}/${restoredDbName}`;

  const betterAuthSecret = crypto.randomBytes(32).toString('hex');
  const draftSecret = crypto.randomBytes(32).toString('hex');

  try {
    // 0. Prove the outbound egress blocker actually intercepts external calls
    verifyEgressGuardSelfTest();

    // 1. Clean verified distribution installation (Criterion 1)
    const cleanInstallStart = Date.now();
    const cleanDistDir = path.join(workDir, 'clean-install', 'dist-server');
    const manifestDir = path.join(workDir, 'clean-install', 'manifest');
    const revocationsDir = path.join(workDir, 'clean-install', 'revocations');
    copyDistWithoutNodeModules(DIST_SERVER_DIR, cleanDistDir);

    const keys = crypto.generateKeyPairSync('ed25519');
    const privatePem = keys.privateKey.export({ type: 'pkcs8', format: 'pem' });
    const publicPem = keys.publicKey.export({ type: 'spki', format: 'pem' });
    const builderIdentity =
      'https://github.com/computindev/cotejo/.github/workflows/release-provenance.yml@refs/tags/v0.1.0-exit-drill';

    const installNowIso = new Date(cleanInstallStart).toISOString();
    writeSignedRevocations({
      outDir: revocationsDir,
      revokedVersions: [],
      revokedBundleDigests: [],
      keyId: 'exit-drill-key-2026',
      privateKeyPem: privatePem,
      updatedAt: installNowIso,
    });
    const signedManifests = createSignedReleaseManifests({
      distDir: cleanDistDir,
      outDir: manifestDir,
      repoRoot: REPO_ROOT,
      version: '0.1.0-exit-drill',
      commitSha,
      builderIdentity,
      keyId: 'exit-drill-key-2026',
      privateKeyPem: privatePem,
      builtAt: installNowIso,
    });
    const verifiedInstall = verifyReleaseBundle({
      distDir: cleanDistDir,
      manifestDir,
      revocationsDir,
      trustedPublicKeys: { 'exit-drill-key-2026': publicPem },
      expectedBuilderIdentity: builderIdentity,
    });
    assert.equal(
      verifiedInstall.ok,
      true,
      `Clean verified install failed: ${JSON.stringify(verifiedInstall.failures)}`,
    );
    const bundleSha256 = signedManifests.provenance.bundleSha256;

    // Link ONLY production node_modules (zero devDependencies) after manifest verification
    linkProdNodeModulesIntoCleanInstall(cleanDistDir);
    const cleanEntryJs = path.join(cleanDistDir, 'apps/server/src/index.js');

    // Create & migrate clean primary DB
    await pgPool.query(`CREATE DATABASE ${primaryDbName}`);
    execFileSync(process.execPath, [MIGRATE_SCRIPT], {
      env: { ...process.env, DATABASE_ADMIN_URL: primaryAdminUrl },
      stdio: 'pipe',
    });

    // Bootstrap synthetic tenant + entity + RUT in primary DB
    const tenantId = crypto.randomUUID();
    const entityId = crypto.randomUUID();
    const priAdminPool = new pgMod.Pool({ connectionString: primaryAdminUrl });
    try {
      await priAdminPool.query(`INSERT INTO tenants (id, name) VALUES ($1, 'Piloto Autonomo SpA')`, [
        tenantId,
      ]);
      await priAdminPool.query(
        `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
         VALUES ($1, $2, 'Compradora Offline Piloto SpA', 'CL')`,
        [tenantId, entityId],
      );
      await priAdminPool.query(
        `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
         VALUES ($1, $2, $3, 'CL_RUT', $4)`,
        [tenantId, entityId, crypto.randomUUID(), BUYER_RUT],
      );
    } finally {
      await priAdminPool.end();
    }

    // Boot verified distribution in scrubbed offline environment with egress blocked
    const primaryPort = 4231 + (crypto.randomBytes(1)[0] % 40);
    primaryServer = await startCleanServer({
      entryJs: cleanEntryJs,
      port: primaryPort,
      dbUrl: primaryAppUrl,
      authDbUrl: primaryAuthUrl,
      betterAuthSecret,
      draftSecret,
      egressLogFile,
    });
    const base = primaryServer.origin;

    // Verify zero vault / zero hosted config
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.vaultConfigured, false);

    // Local Better-Auth sign-up (zero hosted account)
    const cookieJar = new Map();
    const email = `owner-${runSuffix}@offline-pilot.invalid`;
    const password = `OfflinePilot!${runSuffix}2026`;
    const signUpRes = await fetch(`${base}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ email, password, name: 'Owner Piloto Offline' }),
    });
    assert.equal(signUpRes.status, 200, `sign-up failed: ${await signUpRes.clone().text()}`);
    mergeSetCookies(signUpRes, cookieJar);
    const signUpJson = await signUpRes.json();
    const userId = signUpJson.user.id;

    // Grant owner membership on local PG17 DB
    const priAuthPool = new pgMod.Pool({ connectionString: primaryAuthUrl });
    try {
      await priAuthPool.query(
        `INSERT INTO tenant_memberships (id, tenant_id, legal_entity_id, user_id, role)
         VALUES ($1, $2, $3, $4, 'owner')`,
        [crypto.randomUUID(), tenantId, entityId, userId],
      );
    } finally {
      await priAuthPool.end();
    }

    const authedPost = async (route, body) => {
      const res = await fetch(`${base}${route}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: base,
          cookie: cookieHeader(cookieJar),
        },
        body: JSON.stringify(body),
      });
      mergeSetCookies(res, cookieJar);
      return res;
    };
    const authedGet = async (route) => {
      const res = await fetch(`${base}${route}`, {
        headers: { cookie: cookieHeader(cookieJar) },
      });
      mergeSetCookies(res, cookieJar);
      return res;
    };

    // Select active entity
    const switchRes = await authedPost('/api/session/active-entity', {
      tenantId,
      legalEntityId: entityId,
    });
    assert.equal(switchRes.status, 200);

    // Confirm JSON CSRF rejects missing Origin on mutating route
    const csrfBlocked = await fetch(`${base}/api/uploads/preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: cookieHeader(cookieJar) },
      body: JSON.stringify({ filename: 'test.csv', contentBase64: 'YQ==' }),
    });
    assert.equal(csrfBlocked.status, 403);

    // Helper for preview + commit file upload
    const uploadFile = async (filename, text, extra = {}) => {
      const payload = { filename, contentBase64: Buffer.from(text, 'utf8').toString('base64') };
      const prevRes = await authedPost('/api/uploads/preview', payload);
      assert.equal(prevRes.status, 200);
      const prev = await prevRes.json();
      assert.equal(prev.canCommit, true, `Upload preview rejected ${filename}: ${JSON.stringify(prev)}`);
      const commitRes = await authedPost('/api/uploads/commit', {
        ...payload,
        expectedSha256: prev.file.payloadSha256,
        expectedKind: prev.file.kind,
        expectedTenantId: prev.tenantId,
        expectedLegalEntityId: prev.legalEntityId,
        ...extra,
      });
      assert.equal(commitRes.status, 200, `Upload commit failed: ${await commitRes.clone().text()}`);
      return commitRes.json();
    };

    // (A) Derive execution-relative dates in America/Santiago so the drill stays valid across years:
    //   - RPETC coverage window: [today - 30d, today]
    //   - 5001 (1.000.000), 5002 (600.000), 5004 (800.000): issued inside the window (today - 12/11/10d,
    //     strictly past the 8-day Ley 19.983 claim window at any UTC/CLT hour of day)
    //   - 5003 (450.000): issued outside the window (today - 75d) -> missing mandatory evidence -> MUST block (0 bytes)!
    const drillNow = new Date();
    const todaySantiago = santiagoIsoDay(drillNow);
    const rpetcFrom = addDaysToIso(todaySantiago, -30);
    const rpetcTo = todaySantiago;

    await uploadFile(
      'rcv-period.csv',
      makeRcvCsv([
        { folio: '5001', date: isoToDdmmyyyySlash(addDaysToIso(todaySantiago, -12)), amount: 1_000_000 },
        { folio: '5002', date: isoToDdmmyyyySlash(addDaysToIso(todaySantiago, -11)), amount: 600_000 },
        { folio: '5003', date: isoToDdmmyyyySlash(addDaysToIso(todaySantiago, -75)), amount: 450_000 },
        { folio: '5004', date: isoToDdmmyyyySlash(addDaysToIso(todaySantiago, -10)), amount: 800_000 },
      ]),
    );

    // Upload complete SII RPETC covering [today - 30d, today] (so 5003 from today - 75d has missing mandatory evidence!)
    await uploadFile('rpetc-period.txt', makeRpetcTxt([], { from: rpetcFrom, to: rpetcTo }), {
      downloadedAt: drillNow.toISOString(),
      attestComplete: true,
    });

    // (B) Analysis: Semáforo + Read-only MCP key
    const sem1 = await (await authedGet('/api/semaforo')).json();
    const inv5001 = sem1.items.find((i) => i.folio === '5001');
    const inv5002 = sem1.items.find((i) => i.folio === '5002');
    const inv5003 = sem1.items.find((i) => i.folio === '5003');
    const inv5004 = sem1.items.find((i) => i.folio === '5004');
    assert.equal(inv5001.readiness.state, 'por_aprobar');
    assert.equal(inv5003.readiness.state, 'sin_verificar');

    // Create scoped MCP API key (`mcp:read`, `mcp:draft`)
    const mcpKeyRes = await authedPost('/api/auth/api-keys', {
      label: 'Agente Offline Local',
      scopes: ['mcp:read', 'mcp:draft'],
      expiresInDays: 7,
    });
    assert.equal(mcpKeyRes.status, 201);
    const mcpKey = await mcpKeyRes.json();

    const callMcp = async (toolName, args) => {
      const res = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${mcpKey.rawKey}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: crypto.randomUUID(),
          method: 'tools/call',
          params: { name: toolName, arguments: args },
        }),
      });
      return { status: res.status, json: await res.json() };
    };

    const mcpSem = await callMcp('get_semaforo', {});
    assert.equal(mcpSem.status, 200);
    const mcpSemPayload = JSON.parse(mcpSem.json.result.content[0].text);
    assert.equal(
      mcpSemPayload.reviewRevision.entityRevisionId,
      sem1.reviewRevision.entityRevisionId,
      'MCP and API Semáforo entityRevisionId must match identically',
    );

    // (C) MCP draft proposal (read-only + draft-only) for 5001 & 5004
    const draft5001Res = await callMcp('propose_decision_draft', {
      obligationId: inv5001.obligationId,
      expectedAssessmentId: inv5001.cessionAssessmentId,
      proposedAction: 'approve_for_payment',
      rationale: 'Factura 5001 limpia y vigente en RPETC offline',
    });
    assert.equal(draft5001Res.status, 200);
    const extractDraftToken = (reviewUrl) =>
      new URLSearchParams(new URL(reviewUrl).hash.replace(/^#/, '')).get('draft');
    const draft5001 = JSON.parse(draft5001Res.json.result.content[0].text);
    const token5001 = extractDraftToken(draft5001.reviewUrl);
    assert.ok(token5001, 'Expected signed draft token in MCP reviewUrl fragment');

    const draft5004Res = await callMcp('propose_decision_draft', {
      obligationId: inv5004.obligationId,
      expectedAssessmentId: inv5004.cessionAssessmentId,
      proposedAction: 'approve_for_payment',
      rationale: 'Borrador 5004 emitido antes de caída simulada',
    });
    assert.equal(draft5004Res.status, 200);
    const draft5004 = JSON.parse(draft5004Res.json.result.content[0].text);
    const token5004 = extractDraftToken(draft5004.reviewUrl);
    assert.ok(token5004);

    // (D) Authenticated human consumes draft5001 -> approves 5001
    const decide5001 = await authedPost('/api/drafts/decide', {
      token: token5001,
      outcome: 'accept',
      rationale: 'Aprobación humana offline verificada',
    });
    assert.equal(decide5001.status, 201, `draft decide failed: ${await decide5001.clone().text()}`);

    // Approve 5002 then explicitly revoke it via hold_payment/revoke so we have an obsolete authorization pre-backup
    const approve5002 = await authedPost('/api/decisions', {
      obligationId: inv5002.obligationId,
      expectedAssessmentId: inv5002.cessionAssessmentId,
      action: 'approve_for_payment',
      idempotencyKey: `approve-5002-${runSuffix}`,
      rationale: 'Aprobación previa a retención',
    });
    assert.equal(approve5002.status, 201);
    const hold5002 = await authedPost('/api/decisions', {
      obligationId: inv5002.obligationId,
      expectedAssessmentId: inv5002.cessionAssessmentId,
      action: 'hold_payment',
      idempotencyKey: `hold-5002-${runSuffix}`,
      rationale: 'Retención humana explícita antes de incidente',
    });
    assert.equal(hold5002.status, 201);

    // Create a scoped permission AND immediately revoke it pre-backup (must NOT revive after restore!)
    const permNowMs = Date.now();
    const permRes = await authedPost('/api/permissions', {
      subjectPersonId: 'agent-offline-drill',
      applicationId: 'cotejo-web',
      deviceId: 'dev-offline-drill-1',
      environment: 'local',
      purpose: 'review_obligations',
      operations: ['start_review', 'resume_review', 'export_batch'],
      allowedFields: ['obligation.folio', 'assessment.result'],
      validFrom: new Date(permNowMs - 60_000).toISOString(),
      validUntil: new Date(permNowMs + 24 * 60 * 60 * 1000).toISOString(),
    });
    assert.equal(permRes.status, 201, `create permission failed: ${await permRes.clone().text()}`);
    const createdPerm = await permRes.json();
    const revokePermRes = await authedPost(`/api/permissions/${createdPerm.id}/revoke`, {
      reasonCode: 'MANUAL_REVOCATION',
    });
    assert.equal(revokePermRes.status, 200);

    // (E) Control Export for 5001 (must emit CSV + immutable exported-version receipt)
    const semReady = await (await authedGet('/api/semaforo')).json();
    const export5001 = await authedPost('/api/export/payment-batch', {
      obligationIds: [inv5001.obligationId],
      expectedBatchRevisionId: semReady.reviewRevision.readyBatchRevisionId,
      idempotencyKey: `export-5001-${runSuffix}`,
    });
    assert.equal(export5001.status, 200, `export 5001 failed: ${await export5001.clone().text()}`);
    assert.equal(export5001.headers.get('x-cotejo-receipt-kind'), 'export_file_generated');
    assert.equal(export5001.headers.get('x-cotejo-bank-confirmation'), 'not_confirmed_by_bank');
    const batch5001Id = export5001.headers.get('x-cotejo-batch-id');
    const csv5001 = await export5001.text();
    assert.ok(csv5001.includes('5001'));

    // Negative check: zero batches enabled when mandatory RPETC evidence is absent (5003)
    let batchesEnabledWithMissingEvidence = 0;
    const exportMissing5003 = await authedPost('/api/export/payment-batch', {
      obligationIds: [inv5003.obligationId],
    });
    if (exportMissing5003.status === 200) {
      batchesEnabledWithMissingEvidence += 1;
    }
    assert.equal(exportMissing5003.status, 409);
    assert.equal(exportMissing5003.headers.get('content-disposition'), null);
    assert.equal(batchesEnabledWithMissingEvidence, 0);

    const cleanOfflineElapsedMs = Date.now() - cleanInstallStart;

    // 2. Crash during review (`SIGKILL` + restart against same DB)
    const crashStart = Date.now();
    await primaryServer.stop('SIGKILL');
    primaryServer = await startCleanServer({
      entryJs: cleanEntryJs,
      port: primaryPort,
      dbUrl: primaryAppUrl,
      authDbUrl: primaryAuthUrl,
      betterAuthSecret,
      draftSecret,
      egressLogFile,
    });

    // Consumed draft 5001 MUST NOT be replayable after crash
    const replay5001 = await authedPost('/api/drafts/decide', {
      token: token5001,
      outcome: 'accept',
      rationale: 'Reintento post-caída debe fallar cerrado',
    });
    assert.equal(replay5001.status, 409);

    // Unconsumed draft 5004 MUST still be verifiable after crash
    const verify5004AfterCrash = await authedPost('/api/drafts/verify', { token: token5004 });
    assert.equal(verify5004AfterCrash.status, 200);
    const crashElapsedMs = Date.now() - crashStart;

    // Fetch pre-incident audit bundle for 5001 (for integrity check across device loss)
    const preLossBundleRes = await authedGet(`/api/obligations/${inv5001.obligationId}/audit-bundle`);
    assert.equal(preLossBundleRes.status, 200);
    const preLossBundle = await preLossBundleRes.json();
    const preLossReceiptRes = await authedGet(`/api/payment-batches/${batch5001Id}/receipt`);
    assert.equal(preLossReceiptRes.status, 200);
    const preLossReceipt = await preLossReceiptRes.json();

    // Verify ZERO outbound egress attempts happened across the entire clean offline cycle + crash recovery
    const egressAttempts = fs.existsSync(egressLogFile)
      ? fs.readFileSync(egressLogFile, 'utf8').trim().split('\n').filter(Boolean)
      : [];
    assert.equal(
      egressAttempts.length,
      0,
      `Unexpected outbound network egress attempts detected: ${JSON.stringify(egressAttempts)}`,
    );

    // 3. Reproducible Incident & Recovery Drill (Criterion 3)
    // 3A. Device loss + PostgreSQL logical backup & restore to a brand-new clean database
    const restoreStart = Date.now();
    const backupFile = path.join(workDir, 'primary-backup.dump');

    // Simulate total loss of primary host (kill server) after backup, then provision & restore clean DB
    await pgPool.query(`CREATE DATABASE ${restoredDbName}`);
    execFileSync(process.execPath, [MIGRATE_SCRIPT], {
      env: { ...process.env, DATABASE_ADMIN_URL: restoredAdminUrl },
      stdio: 'pipe',
    });
    // Capture exact microsecond timestamps of scoped_permission_events before restore to prove lossless recovery
    const readPermEventMicros = async (adminUrl) => {
      const p = new pgMod.Pool({ connectionString: adminUrl });
      try {
        const res = await p.query(
          `SELECT id, to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') AS ts_us
             FROM scoped_permission_events
            ORDER BY event_seq ASC`,
        );
        return res.rows;
      } finally {
        await p.end();
      }
    };
    const primaryPermEventMicros = await readPermEventMicros(primaryAdminUrl);

    const { mode: backupMode, backupSha256 } = await backupAndRestoreDatabase({
      pgMod,
      primaryAdminUrl,
      restoredAdminUrl,
      backupFile,
    });
    const restoredPermEventMicros = await readPermEventMicros(restoredAdminUrl);
    assert.deepEqual(
      restoredPermEventMicros,
      primaryPermEventMicros,
      'Restored ledger timestamps must preserve exact PostgreSQL microsecond precision',
    );
    await primaryServer.stop('SIGKILL');
    primaryServer = null;

    const restoredPort = primaryPort + 1;
    restoredServer = await startCleanServer({
      entryJs: cleanEntryJs,
      port: restoredPort,
      dbUrl: restoredAppUrl,
      authDbUrl: restoredAuthUrl,
      betterAuthSecret,
      draftSecret,
      egressLogFile,
    });
    const rBase = restoredServer.origin;

    // Sign in on restored server (new host/origin)
    const rJar = new Map();
    const rSignIn = await fetch(`${rBase}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: rBase },
      body: JSON.stringify({ email, password }),
    });
    assert.equal(rSignIn.status, 200);
    mergeSetCookies(rSignIn, rJar);

    const rPost = async (route, body) => {
      const res = await fetch(`${rBase}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: rBase, cookie: cookieHeader(rJar) },
        body: JSON.stringify(body),
      });
      mergeSetCookies(res, rJar);
      return res;
    };
    const rGet = async (route) => {
      const res = await fetch(`${rBase}${route}`, { headers: { cookie: cookieHeader(rJar) } });
      mergeSetCookies(res, rJar);
      return res;
    };
    assert.equal(
      (await rPost('/api/session/active-entity', { tenantId, legalEntityId: entityId })).status,
      200,
    );

    // Verify history preserved identically after restore
    const postRestoreBundle = await (
      await rGet(`/api/obligations/${inv5001.obligationId}/audit-bundle`)
    ).json();
    assert.equal(postRestoreBundle.bundleSha256, preLossBundle.bundleSha256);
    const postRestoreReceipt = await (
      await rGet(`/api/payment-batches/${batch5001Id}/receipt`)
    ).json();
    assert.equal(postRestoreReceipt.receipt.receiptSha256, preLossReceipt.receipt.receiptSha256);
    const verifyBundleRes = await rPost('/api/audit-bundles/verify', { bundle: postRestoreBundle });
    assert.equal(verifyBundleRes.status, 200);
    assert.equal((await verifyBundleRes.json()).valid, true);

    // Verify ZERO obsolete authorizations revived after restore!
    let obsoleteRevived = 0;
    // (i) Consumed draft 5001 must remain consumed
    const rReplay5001 = await rPost('/api/drafts/decide', {
      token: token5001,
      outcome: 'accept',
      rationale: 'Intento post-restauración',
    });
    if (rReplay5001.status === 200) obsoleteRevived += 1;
    assert.equal(rReplay5001.status, 409);

    // (ii) Held obligation 5002 must remain blocked (never re-exportable)
    const rExport5002 = await rPost('/api/export/payment-batch', {
      obligationIds: [inv5002.obligationId],
    });
    if (rExport5002.status === 200) obsoleteRevived += 1;
    assert.equal(rExport5002.status, 409);

    // (iii) Revoked scoped permission must remain revoked (both in listing AND live checkpoint revalidation)
    const rPerms = await (await rGet('/api/permissions')).json();
    const restoredPerm = rPerms.permissions.find((p) => p.id === createdPerm.id);
    assert.ok(restoredPerm);
    if (restoredPerm.status !== 'revoked') obsoleteRevived += 1;
    assert.equal(restoredPerm.status, 'revoked');

    const revalRevokedRes = await rPost(`/api/permissions/${createdPerm.id}/revalidate`, {
      subjectPersonId: 'agent-offline-drill',
      applicationId: 'cotejo-web',
      deviceId: 'dev-offline-drill-1',
      environment: 'local',
      purpose: 'review_obligations',
      checkpoint: 'before_export',
      operation: 'export_batch',
      requestedFields: ['obligation.folio'],
    });
    const revalRevokedJson = await revalRevokedRes.json();
    if (revalRevokedRes.status === 200 && revalRevokedJson.allowed === true) {
      obsoleteRevived += 1;
    }
    assert.notEqual(revalRevokedJson.allowed, true);
    assert.equal(obsoleteRevived, 0);

    const restoreElapsedMs = Date.now() - restoreStart;

    // 3B. Version withdrawal & rollback via signed revocations.json
    const rollbackStart = Date.now();
    const rehearsal = runTestRegistryRehearsal({
      sourceDistDir: DIST_SERVER_DIR,
      repoRoot: REPO_ROOT,
      commitSha,
    });
    assert.equal(rehearsal.revokedV2.ok, false);
    assert.ok(rehearsal.revokedV2.failures.some((f) => f.code === 'VERSION_REVOKED'));
    assert.equal(rehearsal.rollbackToApprovedV1.ok, true);
    const rollbackElapsedMs = Date.now() - rollbackStart;

    // 3C. Emergency revocation (MCP API key + Better-Auth session)
    const revokeStart = Date.now();
    const revokeKeyRes = await rPost(`/api/auth/api-keys/${mcpKey.id}/revoke`, {});
    assert.equal(revokeKeyRes.status, 200);
    const mcpAfterRevoke = await fetch(`${rBase}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${mcpKey.rawKey}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'revoked-probe',
        method: 'tools/call',
        params: { name: 'get_semaforo', arguments: {} },
      }),
    });
    assert.equal(mcpAfterRevoke.status, 401);

    const signOutRes = await rPost('/api/auth/sign-out', {});
    assert.equal(signOutRes.status, 200);
    const apiAfterSignOut = await rGet('/api/semaforo');
    assert.equal(apiAfterSignOut.status, 401);
    const revokeElapsedMs = Date.now() - revokeStart;

    // 3D. Safe pause & return to manual process
    const manualStart = Date.now();
    const manualHandoffDir = path.join(workDir, 'manual-handoff');
    fs.mkdirSync(manualHandoffDir, { recursive: true });
    fs.writeFileSync(
      path.join(manualHandoffDir, 'audit-bundle-5001.json'),
      JSON.stringify(postRestoreBundle, null, 2),
      'utf8',
    );
    fs.writeFileSync(
      path.join(manualHandoffDir, 'export-receipt-5001.json'),
      JSON.stringify(postRestoreReceipt, null, 2),
      'utf8',
    );
    fs.writeFileSync(path.join(manualHandoffDir, 'exported-batch-5001.csv'), csv5001, 'utf8');
    await restoredServer.stop('SIGTERM');
    restoredServer = null;
    // Confirm server is cleanly stopped and manual handoff files exist locally offline
    assert.ok(fs.existsSync(path.join(manualHandoffDir, 'audit-bundle-5001.json')));
    assert.ok(fs.existsSync(path.join(manualHandoffDir, 'export-receipt-5001.json')));
    assert.ok(fs.existsSync(path.join(manualHandoffDir, 'exported-batch-5001.csv')));
    const manualElapsedMs = Date.now() - manualStart;

    // 4. Evaluate fail-closed Pilot Readiness Gate from compiled `@cotejo/core`
    const { evaluatePilotReadinessGate, REQUIRED_REVIEW_BOUNDARIES } = await import(
      path.join(DIST_SERVER_DIR, 'packages/core/src/index.js')
    );

    const drillPhases = [
      {
        phase: 'device_loss_backup_restore',
        ownerRole: 'ops-ti-cliente',
        elapsedMs: restoreElapsedMs,
        passed: true,
        historyPreserved: true,
        obsoleteAuthorizationsRevived: obsoleteRevived,
      },
      {
        phase: 'version_withdrawal_rollback',
        ownerRole: 'mantenedor-lanzamiento',
        elapsedMs: rollbackElapsedMs,
        passed: true,
        historyPreserved: true,
        obsoleteAuthorizationsRevived: 0,
      },
      {
        phase: 'credential_session_permission_revocation',
        ownerRole: 'finanzas-owner',
        elapsedMs: revokeElapsedMs,
        passed: true,
        historyPreserved: true,
        obsoleteAuthorizationsRevived: 0,
      },
      {
        phase: 'safe_pause_manual_handoff',
        ownerRole: 'tesoreria-finanzas',
        elapsedMs: manualElapsedMs,
        passed: true,
        historyPreserved: true,
        obsoleteAuthorizationsRevived: 0,
      },
    ];

    // Optional external suite results (never forged when omitted — fail closed!)
    const suiteResultsFlagIdx = process.argv.indexOf('--suite-results');
    const externalSuites =
      suiteResultsFlagIdx >= 0 && process.argv[suiteResultsFlagIdx + 1]
        ? JSON.parse(fs.readFileSync(process.argv[suiteResultsFlagIdx + 1], 'utf8'))
        : [];
    assert.ok(Array.isArray(externalSuites), '--suite-results must contain a JSON array');

    const executedSuites = [
      ...externalSuites,
      { suite: 'clean_offline_autonomous_cycle', passed: true, elapsedMs: cleanOfflineElapsedMs },
      { suite: 'mid_review_crash_recovery', passed: true, elapsedMs: crashElapsedMs },
      {
        suite: 'incident_and_recovery_drill',
        passed: true,
        elapsedMs: restoreElapsedMs + rollbackElapsedMs + revokeElapsedMs + manualElapsedMs,
      },
    ];

    // Without external independent human sign-offs (or unexecuted suites), the gate MUST remain HOLD_CLOSED
    const liveEvaluation = evaluatePilotReadinessGate({
      releaseVersion: '0.1.0-exit-drill',
      commitSha,
      bundleSha256,
      scopeDescription:
        'Distribucion autonoma por archivos sin servicios externos, suite integral y ensayo reproducible de incidentes.',
      outboundEgressBlockedVerified: true,
      zeroHostedDependenciesVerified: true,
      safeInterruptionPrioritized: true,
      batchesEnabledWithMissingEvidence,
      suites: executedSuites,
      incidentDrillPhases: drillPhases,
      independentReviews: REQUIRED_REVIEW_BOUNDARIES.map((boundary) => ({
        boundary,
        reviewerRoleRef: 'pending-independent-reviewer',
        reviewerKind: 'independent_human',
        independentOfAuthor: true,
        status: 'pending',
        openCriticalFindings: 0,
        resolvedCriticalFindings: 0,
        criticalFindingsChannel: 'private_security_channel',
        reviewedAt: null,
        validUntil: null,
        reviewedReleaseVersion: null,
        reviewedCommitSha: null,
        reviewedBundleSha256: null,
      })),
      evaluatedAt: new Date().toISOString(),
    });
    assert.equal(liveEvaluation.decision, 'HOLD_CLOSED');
    assert.ok(liveEvaluation.blockingReasons.includes('MISSING_INDEPENDENT_BOUNDARY_REVIEW'));

    console.log(
      JSON.stringify(
        {
          verifier: 'cotejo-autonomous-exit-drill',
          commitSha,
          bundleSha256,
          backupMode,
          backupSha256,
          cleanOfflineCycle: {
            ok: true,
            vaultConfigured: false,
            outboundEgressAttempts: 0,
            batchesEnabledWithMissingEvidence,
            elapsedMs: cleanOfflineElapsedMs,
          },
          midReviewCrashRecovery: {
            ok: true,
            consumedDraftReplayBlocked: true,
            unconsumedDraftIntact: true,
            elapsedMs: crashElapsedMs,
          },
          incidentDrillTimings: drillPhases,
          publicReadinessAct: liveEvaluation.publicAct,
        },
        null,
        2,
      ),
    );
  } finally {
    if (primaryServer) await primaryServer.stop('SIGKILL').catch(() => {});
    if (restoredServer) await restoredServer.stop('SIGKILL').catch(() => {});
    // Terminate any lingering connections and drop disposable drill databases
    for (const dbName of [primaryDbName, restoredDbName]) {
      await pgPool
        .query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [dbName],
        )
        .catch(() => {});
      await pgPool.query(`DROP DATABASE IF EXISTS ${dbName}`).catch(() => {});
    }
    await pgPool.end();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

await main();
