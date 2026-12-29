// CI only, after building both profiles. Never pass an administrator URL to either artifact.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertRuntimeRole, createPool, withTenantTx } from '../dist-server/packages/db/src/client.js';

const limited = fileURLToPath(new URL('../dist/limited-sync/server.cjs', import.meta.url));
const self = fileURLToPath(new URL('../dist-server/apps/server/src/index.js', import.meta.url));
const { DATABASE_URL, DATABASE_AUTH_URL, DATABASE_LIMITED_URL } = process.env;

async function assertTcpRefused(host, port) {
  await new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`timed out connecting to ${host}:${port}`));
    }, 2000);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.destroy();
      reject(new Error(`unexpectedly accepted TCP connection on ${host}:${port}`));
    });
    socket.once('error', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function assertLoopbackOnly(port) {
  const probeHosts = new Set(['127.0.0.2', '::1']);
  for (const entries of Object.values(networkInterfaces())) {
    for (const iface of entries ?? []) {
      if (!iface.internal && iface.address && !iface.address.toLowerCase().startsWith('fe80:')) {
        probeHosts.add(iface.address);
      }
    }
  }
  for (const host of probeHosts) {
    await assertTcpRefused(host, port);
  }
}

async function checkSelfHostedPrivileges() {
  assert.ok(DATABASE_URL && DATABASE_AUTH_URL, 'missing self-hosted test database configuration');
  const pool = createPool(DATABASE_URL);
  const scope = {
    tenantId: '00000000-0000-4000-8000-000000000001',
    legalEntityId: '00000000-0000-4000-8000-000000000002',
  };
  try {
    await withTenantTx(pool, scope, async (client) => {
      await assertRuntimeRole(client);
      const { rows } = await client.query(`
        SELECT r.rolname AS role, has_schema_privilege(r.oid, n.oid, 'USAGE') AS usage,
          count(*) FILTER (WHERE has_table_privilege(r.oid, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
            OR has_any_column_privilege(r.oid, c.oid, 'SELECT,INSERT,UPDATE,REFERENCES'))::int AS tables,
          (SELECT count(*)::int FROM pg_proc p WHERE p.pronamespace = n.oid
            AND has_function_privilege(r.oid, p.oid, 'EXECUTE')) AS functions
        FROM pg_roles r CROSS JOIN pg_namespace n JOIN pg_class c ON c.relnamespace = n.oid
        WHERE r.rolname IN ('app_runtime', 'auth_runtime') AND n.nspname = 'vault' AND c.relkind = 'r'
        GROUP BY r.oid, r.rolname, n.oid ORDER BY r.rolname`);
      console.log('effective privileges: self-hosted = both roles; limited-sync = empty DB only', rows);
      assert.equal(rows.length, 2);
      assert.equal(rows[1].role, 'auth_runtime');
      assert.ok(rows[1].usage && rows[1].tables > 0);
      assert.equal(rows[0].role, 'app_runtime');
      assert.equal(rows[0].usage, false);
      assert.equal(rows[0].tables, 0);
    }, { readOnly: true });
  } finally {
    await pool.end();
  }
}

async function checkStart(entry, env, profile) {
  const child = spawn(process.execPath, [entry], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });
  try {
    await Promise.race([
      once(child.stdout, 'data', { signal: AbortSignal.timeout(15000) }),
      closed.then(([code]) => { throw new Error(`${profile}: startup failed (code=${code}): ${stderr.trim()}`); }),
    ]);
    const port = Number(env.PORT);
    const base = `http://127.0.0.1:${port}`;
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.ok, true);
    if (profile === 'limited-sync') {
      assert.equal(health.profile, profile);
      assert.match(await (await fetch(base)).text(), /Sincronización limitada/);
      await assertLoopbackOnly(port);
      for (const [method, route] of [
        ['POST', '/credenciales'],
        ['GET', '/credenciales'],
        ['POST', '/'],
        ['PUT', '/'],
        ['DELETE', '/'],
        ['PATCH', '/'],
        ['OPTIONS', '/'],
        ['POST', '/api/health'],
        ['PUT', '/api/health'],
        ['DELETE', '/api/health'],
        ['GET', '/api/health?x=1'],
        ['POST', '/api/vault/credentials'],
        ['POST', '/api/ingest/rcv'],
        ['POST', '/api/auth/sign-in/email'],
        ['POST', '/mcp'],
        ['GET', '/mcp'],
      ]) {
        const res = await fetch(base + route, { method });
        assert.equal(res.status, 404, `expected 404 for ${method} ${route}, got ${res.status}`);
      }
    } else assert.equal(health.vaultConfigured, false);
    console.log(`${profile}: built server started and returned health`);
  } finally {
    child.kill('SIGTERM');
    await closed;
  }
}

if (process.argv.includes('--refuse')) {
  const targetDbUrl = DATABASE_LIMITED_URL ?? DATABASE_URL;
  assert.ok(targetDbUrl, 'missing DATABASE_URL / DATABASE_LIMITED_URL for refusal check');
  const run = spawnSync(process.execPath, [limited], { env: { DATABASE_URL: targetDbUrl }, timeout: 10000, encoding: 'utf8' });
  assert.ifError(run.error);
  assert.equal(run.status, 1, `expected limited-sync to refuse startup, got status ${run.status}`);
  assert.match(run.stderr, /UNSAFE_SQL_PRIVILEGES/);
  console.log('limited-sync: refused incompatible SQL privileges');
} else if (process.argv.includes('--refuse-config')) {
  assert.ok(DATABASE_LIMITED_URL, 'missing DATABASE_LIMITED_URL for config refusal check');
  const tempDir = mkdtempSync(join(tmpdir(), 'cotejo-limited-key-'));
  try {
    const fakeKeyPath = join(tempDir, 'synthetic-titular.key');
    writeFileSync(fakeKeyPath, 'SYNTHETIC-KEY-DO-NOT-READ', 'utf8');
    const urlWithKey = `${DATABASE_LIMITED_URL}?sslmode=disable&sslkey=${encodeURIComponent(fakeKeyPath)}`;
    const keyRun = spawnSync(process.execPath, [limited], {
      env: { DATABASE_URL: urlWithKey, PORT: '4213' },
      timeout: 10000,
      encoding: 'utf8',
    });
    assert.ifError(keyRun.error);
    assert.equal(keyRun.status, 1);
    assert.match(keyRun.stderr, /INCOMPATIBLE_SETTING: DATABASE_URL parameter/);
    assert.ok(!keyRun.stderr.includes('synthetic-titular.key'), 'sslkey path was echoed');

    const secretRun = spawnSync(process.execPath, [limited], {
      env: { DATABASE_URL: DATABASE_LIMITED_URL, PORT: '4213', SII_CLAVE_TRIBUTARIA: 'synthetic-sii-secret' },
      timeout: 10000,
      encoding: 'utf8',
    });
    assert.ifError(secretRun.error);
    assert.equal(secretRun.status, 1);
    assert.match(secretRun.stderr, /INCOMPATIBLE_SETTING: SII_CLAVE_TRIBUTARIA/);
    assert.ok(!secretRun.stderr.includes('synthetic-sii-secret'), 'secret value was echoed');
    console.log('limited-sync: refused sslkey URL parameter and unlisted secret against clean empty DB');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
} else {
  assert.ok(DATABASE_LIMITED_URL, 'missing DATABASE_LIMITED_URL for empty-DB limited-sync startup');
  await checkSelfHostedPrivileges();
  await checkStart(self, { DATABASE_URL, DATABASE_AUTH_URL, PORT: '4211' }, 'self-hosted');
  await checkStart(limited, { DATABASE_URL: DATABASE_LIMITED_URL, PORT: '4212' }, 'limited-sync');
}
