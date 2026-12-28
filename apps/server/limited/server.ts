import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import pg from 'pg';
import { assertRuntimeRole } from '../../../packages/db/src/client.js';

// Check effective ACLs, including PUBLIC and column-only grants. No role memberships:
// NOINHERIT alone would still allow SET ROLE. This process never opens an auth pool.
const restricted = `
  SELECT NOT EXISTS (
    SELECT FROM pg_roles r WHERE r.rolname <> current_user AND pg_has_role(r.oid, 'MEMBER')
  ) AND NOT EXISTS (
    SELECT FROM pg_roles WHERE rolname = current_user AND (rolcreaterole OR rolcreatedb OR rolreplication)
  ) AND NOT EXISTS (
    SELECT FROM pg_namespace n WHERE n.nspname = 'vault' AND (
      has_schema_privilege(n.oid, 'USAGE,CREATE') OR
      EXISTS (SELECT FROM pg_class c WHERE c.relnamespace = n.oid AND (
        has_table_privilege(c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN') OR
        has_any_column_privilege(c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
      )) OR
      EXISTS (SELECT FROM pg_proc p WHERE p.pronamespace = n.oid AND has_function_privilege(p.oid, 'EXECUTE'))
    )
  ) AS isolated`;

async function start() {
  for (const name of Object.keys(process.env)) {
    if (/vault|(?:^|_)KEK(?:_|$)|^AUTH_RUNTIME_|^BETTER_AUTH_|^DRAFT_|^COTEJO_ASSISTANT_|^DATABASE_(?!URL$)/i.test(name)) {
      throw new Error(`INCOMPATIBLE_SETTING: ${name}`);
    }
  }
  const { DATABASE_URL, PORT = '4100', COTEJO_PROFILE = 'limited-sync' } = process.env;
  if (COTEJO_PROFILE !== 'limited-sync') throw new Error('INCOMPATIBLE_SETTING: COTEJO_PROFILE');
  if (!DATABASE_URL?.trim()) throw new Error('MISSING_SETTING: DATABASE_URL');
  if (!/^[1-9]\d{0,4}$/.test(PORT) || Number(PORT) > 65535) throw new Error('INVALID_SETTING: PORT');

  let isolated = false;
  try {
    const url = new URL(DATABASE_URL);
    if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error();
    const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1, connectionTimeoutMillis: 5000 });
    try {
      const client = await pool.connect();
      try {
        await client.query('SET search_path = pg_catalog');
        await assertRuntimeRole(client);
        isolated = (await client.query<{ isolated: boolean }>(restricted)).rows[0]?.isolated === true;
      } finally {
        client.release();
      }
    } finally {
      await pool.end();
    }
  } catch {
    throw new Error('SQL_CHECK_FAILED: DATABASE_URL must connect as non-superuser app_runtime without BYPASSRLS');
  }
  if (!isolated) throw new Error('UNSAFE_SQL_PRIVILEGES: remove role memberships and vault grants');

  const page = readFileSync(join(__dirname, 'index.html'));
  createServer((req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'none'; form-action 'none'; frame-ancestors 'none'");
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'GET' && req.url === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, profile: COTEJO_PROFILE }));
    } else if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page);
    } else {
      res.writeHead(404).end();
    }
  }).listen(Number(PORT), '127.0.0.1', () => console.log('limited-sync: status only'));
}

start().catch((err: Error) => {
  console.error(err.message);
  process.exitCode = 1;
});
