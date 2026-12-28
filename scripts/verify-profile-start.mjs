// CI only, after building both profiles. Never pass an administrator URL to either artifact.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { assertRuntimeRole, createPool, withTenantTx } from '../dist-server/packages/db/src/client.js';

const limited = fileURLToPath(new URL('../dist/limited-sync/server.cjs', import.meta.url));
const self = fileURLToPath(new URL('../dist-server/apps/server/src/index.js', import.meta.url));
const { DATABASE_URL, DATABASE_AUTH_URL } = process.env;
assert.ok(DATABASE_URL && DATABASE_AUTH_URL, 'missing test database configuration');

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
    console.log('effective privileges: self-hosted = both roles; limited-sync = app_runtime only', rows);
    assert.equal(rows.length, 2);
    assert.equal(rows[1].role, 'auth_runtime');
    assert.ok(rows[1].usage && rows[1].tables > 0);
    if (!process.argv.includes('--refuse')) {
      assert.deepEqual(rows[0], { role: 'app_runtime', usage: false, tables: 0, functions: 0 });
    }
  }, { readOnly: true });
} finally {
  await pool.end();
}

async function checkStart(entry, env, profile) {
  const child = spawn(process.execPath, [entry], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  try {
    await Promise.race([
      once(child.stdout, 'data', { signal: AbortSignal.timeout(15000) }),
      closed.then(() => { throw new Error(`${profile}: startup failed`); }),
    ]);
    const base = `http://127.0.0.1:${env.PORT}`;
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.ok, true);
    if (profile === 'limited-sync') {
      assert.equal(health.profile, profile);
      assert.match(await (await fetch(base)).text(), /Sincronización limitada/);
      for (const route of ['/api/vault/credentials', '/api/ingest/rcv', '/api/auth/sign-in/email', '/mcp', '/api/health']) {
        assert.equal((await fetch(base + route, { method: 'POST' })).status, 404);
      }
    } else assert.equal(health.vaultConfigured, false);
    console.log(`${profile}: built server started and returned health`);
  } finally {
    child.kill('SIGTERM');
    await closed;
  }
}

if (process.argv.includes('--refuse')) {
  const run = spawnSync(process.execPath, [limited], { env: { DATABASE_URL }, timeout: 10000, encoding: 'utf8' });
  assert.ifError(run.error);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /UNSAFE_SQL_PRIVILEGES/);
  console.log('limited-sync: refused incompatible SQL privileges');
} else {
  await checkStart(self, { DATABASE_URL, DATABASE_AUTH_URL, PORT: '4211' }, 'self-hosted');
  await checkStart(limited, { DATABASE_URL, PORT: '4212' }, 'limited-sync');
}
