import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import pg from 'pg';
import { assertRuntimeRole } from '../../../packages/db/src/client.js';

export const LIMITED_BIND_HOST = '127.0.0.1' as const;

export const ALLOWED_ENV_NAMES = Object.freeze([
  'DATABASE_URL',
  'PORT',
  'COTEJO_PROFILE',
  'PATH',
  'TZ',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'PWD',
  'TERM',
] as const);

const ALLOWED_ENV_SET = new Set<string>(ALLOWED_ENV_NAMES);

export const ALLOWED_DB_URL_PARAMS = Object.freeze([
  'sslmode',
  'connect_timeout',
] as const);

const ALLOWED_DB_URL_PARAM_SET = new Set<string>(ALLOWED_DB_URL_PARAMS);
const ALLOWED_SSL_MODES = new Set<string>([
  'disable',
  'allow',
  'prefer',
  'require',
  'verify-ca',
  'verify-full',
]);

export interface LimitedRouteContext {
  readonly profile: string;
  readonly page: Buffer;
}

export interface LimitedRoute {
  readonly method: 'GET';
  readonly path: '/' | '/api/health';
  readonly handle: (res: ServerResponse, ctx: LimitedRouteContext) => void;
}

export const LIMITED_ROUTES: readonly LimitedRoute[] = Object.freeze([
  Object.freeze({
    method: 'GET',
    path: '/api/health',
    handle: (res: ServerResponse, ctx: LimitedRouteContext) => {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({ ok: true, profile: ctx.profile }),
      );
    },
  }),
  Object.freeze({
    method: 'GET',
    path: '/',
    handle: (res: ServerResponse, ctx: LimitedRouteContext) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(ctx.page);
    },
  }),
]);

export const LIMITED_ROUTE_INVENTORY: readonly string[] = Object.freeze(
  LIMITED_ROUTES.map((route) => `${route.method} ${route.path}`).sort(),
);

// Check effective ACLs across all non-system schemas, including PUBLIC, ownership,
// views, materialized views, sequences, column grants and functions.
// No role memberships: NOINHERIT alone would still allow SET ROLE.
// This profile requires an empty dedicated database and never opens an auth pool.
export const RESTRICTED_SQL_QUERY = `
  SELECT NOT EXISTS (
    SELECT FROM pg_roles r WHERE r.rolname <> current_user AND pg_has_role(r.oid, 'MEMBER')
  ) AND NOT EXISTS (
    SELECT FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)
  ) AND NOT EXISTS (
    SELECT FROM pg_database d
    JOIN pg_roles cur ON cur.rolname = current_user
    WHERE d.datname = current_database() AND (d.datdba = cur.oid OR has_database_privilege(d.oid, 'CREATE'))
  ) AND NOT EXISTS (
    SELECT FROM pg_foreign_server s WHERE has_server_privilege(s.oid, 'USAGE')
  ) AND NOT EXISTS (
    SELECT FROM pg_namespace n
    JOIN pg_roles cur ON cur.rolname = current_user
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND n.nspname NOT LIKE 'pg_temp%'
      AND n.nspname NOT LIKE 'pg_toast_temp%'
      AND (
        n.nspowner = cur.oid
        OR has_schema_privilege(n.oid, 'CREATE')
        OR (n.nspname <> 'public' AND has_schema_privilege(n.oid, 'USAGE'))
        OR EXISTS (
          SELECT FROM pg_class c
          WHERE c.relnamespace = n.oid AND (
            c.relowner = cur.oid
            OR (c.relkind IN ('r', 'p', 'v', 'm', 'f', 't') AND (
              has_table_privilege(c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
              OR has_any_column_privilege(c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
            ))
            OR (c.relkind = 'S' AND has_sequence_privilege(c.oid, 'USAGE,SELECT,UPDATE'))
          )
        )
        OR EXISTS (
          SELECT FROM pg_proc p
          WHERE p.pronamespace = n.oid AND (
            p.proowner = cur.oid
            OR has_function_privilege(p.oid, 'EXECUTE')
          )
        )
      )
  ) AS isolated`;

export interface ValidatedLimitedConfig {
  readonly databaseUrl: string;
  readonly port: number;
  readonly profile: 'limited-sync';
}

export function validateDatabaseUrl(rawUrl: string): string {
  if (rawUrl !== rawUrl.trim()) {
    throw new Error('SQL_CHECK_FAILED: DATABASE_URL must connect as non-superuser app_runtime without BYPASSRLS');
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('SQL_CHECK_FAILED: DATABASE_URL must connect as non-superuser app_runtime without BYPASSRLS');
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname) {
    throw new Error('SQL_CHECK_FAILED: DATABASE_URL must connect as non-superuser app_runtime without BYPASSRLS');
  }
  if (url.hash !== '') {
    throw new Error('INCOMPATIBLE_SETTING: DATABASE_URL parameter');
  }
  const seen = new Set<string>();
  for (const [param, value] of url.searchParams.entries()) {
    if (!ALLOWED_DB_URL_PARAM_SET.has(param) || seen.has(param)) {
      throw new Error('INCOMPATIBLE_SETTING: DATABASE_URL parameter');
    }
    seen.add(param);
    if (param === 'sslmode' && !ALLOWED_SSL_MODES.has(value)) {
      throw new Error('INCOMPATIBLE_SETTING: DATABASE_URL parameter');
    }
    if (param === 'connect_timeout' && !/^[1-9]\d{0,3}$/.test(value)) {
      throw new Error('INCOMPATIBLE_SETTING: DATABASE_URL parameter');
    }
  }
  return url.href;
}

export function validateLimitedConfig(env: Record<string, string | undefined>): ValidatedLimitedConfig {
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (!ALLOWED_ENV_SET.has(name)) {
      throw new Error(`INCOMPATIBLE_SETTING: ${name}`);
    }
  }
  const { DATABASE_URL, PORT = '4100', COTEJO_PROFILE = 'limited-sync' } = env;
  if (COTEJO_PROFILE !== 'limited-sync') throw new Error('INCOMPATIBLE_SETTING: COTEJO_PROFILE');
  if (!DATABASE_URL?.trim()) throw new Error('MISSING_SETTING: DATABASE_URL');
  if (!/^[1-9]\d{0,4}$/.test(PORT) || Number(PORT) > 65535) throw new Error('INVALID_SETTING: PORT');
  const databaseUrl = validateDatabaseUrl(DATABASE_URL);
  return { databaseUrl, port: Number(PORT), profile: 'limited-sync' };
}

export function createLimitedHandler(profile: string, page: Buffer) {
  return (req: IncomingMessage, res: ServerResponse): void => {
    res.setHeader('Content-Security-Policy', "default-src 'none'; form-action 'none'; frame-ancestors 'none'");
    res.setHeader('Cache-Control', 'no-store');
    const route = LIMITED_ROUTES.find(
      (candidate) => candidate.method === req.method && candidate.path === req.url,
    );
    if (route) {
      route.handle(res, { profile, page });
    } else {
      res.writeHead(404).end();
    }
  };
}

export function listenLimitedServer(port: number, profile: string, page: Buffer): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer(createLimitedHandler(profile, page));
    server.once('error', reject);
    server.listen(port, LIMITED_BIND_HOST, () => {
      server.removeListener('error', reject);
      const addr = server.address();
      if (!addr || typeof addr === 'string' || addr.address !== LIMITED_BIND_HOST) {
        server.close(() => reject(new Error('INCOMPATIBLE_SETTING: non-loopback bind')));
        return;
      }
      resolve(server);
    });
  });
}

export async function startLimitedServer(
  env: Record<string, string | undefined> = process.env,
): Promise<Server> {
  const { databaseUrl, port, profile } = validateLimitedConfig(env);

  let isolated = false;
  try {
    const pool = new pg.Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 5000 });
    try {
      const client = await pool.connect();
      try {
        await client.query('SET search_path = pg_catalog');
        await assertRuntimeRole(client);
        isolated = (await client.query<{ isolated: boolean }>(RESTRICTED_SQL_QUERY)).rows[0]?.isolated === true;
      } finally {
        client.release();
      }
    } finally {
      await pool.end();
    }
  } catch {
    throw new Error('SQL_CHECK_FAILED: DATABASE_URL must connect as non-superuser app_runtime without BYPASSRLS');
  }
  if (!isolated) {
    throw new Error(
      'UNSAFE_SQL_PRIVILEGES: limited-sync requires an empty database with no non-system privileges or role memberships',
    );
  }

  const page = readFileSync(join(__dirname, 'index.html'));
  const server = await listenLimitedServer(port, profile, page);
  console.log('limited-sync: status only');
  return server;
}

declare const require: { main?: unknown } | undefined;
declare const module: unknown;

if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
  startLimitedServer(process.env).catch((err: Error) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
