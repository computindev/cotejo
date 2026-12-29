import { describe, expect, it } from 'vitest';
import {
  ALLOWED_DB_URL_PARAMS,
  ALLOWED_ENV_NAMES,
  LIMITED_BIND_HOST,
  LIMITED_ROUTE_INVENTORY,
  LIMITED_ROUTES,
  RESTRICTED_SQL_QUERY,
  listenLimitedServer,
  validateDatabaseUrl,
  validateLimitedConfig,
} from './server.js';

const BASE_DB_URL = 'postgres://app_runtime:synthetic_pass@127.0.0.1:5439/cotejo_limited';

describe('limited-sync server hardening', () => {
  it('accepts only the documented settings and short OS allowlist, rejecting third-party and admin secrets by name only', () => {
    const allowedEnv: Record<string, string> = {
      DATABASE_URL: BASE_DB_URL,
      PORT: '4212',
      COTEJO_PROFILE: 'limited-sync',
      PATH: '/usr/bin',
      TZ: 'UTC',
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
      LC_CTYPE: 'C.UTF-8',
      TMPDIR: '/tmp',
      PWD: '/',
      TERM: 'dumb',
    };
    expect(Object.keys(allowedEnv).sort()).toEqual([...ALLOWED_ENV_NAMES].sort());
    expect(validateLimitedConfig(allowedEnv)).toEqual({
      databaseUrl: BASE_DB_URL,
      port: 4212,
      profile: 'limited-sync',
    });

    const marker = 'synthetic-secret-value';
    const rejectedNames = [
      'SII_CLAVE_TRIBUTARIA',
      'SII_CERT_PRIVATE_KEY',
      'BANCO_CHILE_CLIENT_SECRET',
      'BANK_PASSWORD',
      'POSTGRES_PASSWORD',
      'APP_RUNTIME_PASSWORD',
      'DISPATCHER_PASSWORD',
      'COTEJO_API_KEY',
      'COTEJO_SIGNING_SECRET',
      'BETTER_AUTH_SECRET',
      'DRAFT_SIGNING_SECRET',
      'APP_KEK',
      'DATABASE_AUTH_URL',
      'PGPASSWORD',
      'PGSSLKEY',
      'PGPASSFILE',
      'HOME',
      'NODE_OPTIONS',
    ];

    for (const name of rejectedNames) {
      for (const value of ['', marker]) {
        let caught: Error | undefined;
        try {
          validateLimitedConfig({ DATABASE_URL: BASE_DB_URL, [name]: value });
        } catch (err) {
          caught = err as Error;
        }
        expect(caught?.message).toBe(`INCOMPATIBLE_SETTING: ${name}`);
        expect(caught?.message).not.toContain(marker);
      }
    }
  });

  it('allows only safe DATABASE_URL parameters and rejects file-reading sslkey/sslcert without echoing values', () => {
    expect([...ALLOWED_DB_URL_PARAMS]).toEqual(['sslmode', 'connect_timeout']);
    expect(validateDatabaseUrl(`${BASE_DB_URL}?sslmode=disable&connect_timeout=5`)).toBe(
      `${BASE_DB_URL}?sslmode=disable&connect_timeout=5`,
    );

    const marker = 'synthetic-private-key-path';
    for (const badUrl of [
      `${BASE_DB_URL}?sslmode=disable&sslkey=/ruta/${marker}.key`,
      `${BASE_DB_URL}?sslcert=/ruta/${marker}.crt`,
      `${BASE_DB_URL}?sslrootcert=/ruta/${marker}.pem`,
      `${BASE_DB_URL}?passfile=/ruta/${marker}.pgpass`,
      `${BASE_DB_URL}?options=-c%20search_path=${marker}`,
      `${BASE_DB_URL}?service=${marker}`,
      `${BASE_DB_URL}?host=/tmp/${marker}`,
      `${BASE_DB_URL}?%73slkey=/ruta/${marker}.key`,
      `${BASE_DB_URL}?sslmode=${marker}`,
      `${BASE_DB_URL}?sslmode=disable&sslmode=require`,
      `${BASE_DB_URL}?connect_timeout=0`,
      `${BASE_DB_URL}#${marker}`,
    ]) {
      let caught: Error | undefined;
      try {
        validateDatabaseUrl(badUrl);
      } catch (err) {
        caught = err as Error;
      }
      expect(caught?.message).toBe('INCOMPATIBLE_SETTING: DATABASE_URL parameter');
      expect(caught?.message).not.toContain(marker);
    }
  });

  it('derives its route inventory from the server route table, binds loopback only, and returns 404 for unknown routes/methods', async () => {
    expect(LIMITED_BIND_HOST).toBe('127.0.0.1');
    expect(LIMITED_ROUTE_INVENTORY).toEqual(
      LIMITED_ROUTES.map((route) => `${route.method} ${route.path}`).sort(),
    );
    expect(LIMITED_ROUTE_INVENTORY).toEqual(['GET /', 'GET /api/health']);

    const server = await listenLimitedServer(0, 'limited-sync', Buffer.from('<h1>Sincronización limitada</h1>'));
    try {
      const addr = server.address();
      expect(addr).not.toBeNull();
      expect(typeof addr).toBe('object');
      if (!addr || typeof addr === 'string') return;
      expect(addr.address).toBe('127.0.0.1');

      const base = `http://127.0.0.1:${addr.port}`;
      const health = await fetch(`${base}/api/health`);
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ ok: true, profile: 'limited-sync' });

      const root = await fetch(`${base}/`);
      expect(root.status).toBe(200);
      expect(await root.text()).toContain('Sincronización limitada');

      for (const [method, path] of [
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
        ['GET', '/api/health?extra=1'],
        ['POST', '/vault'],
        ['GET', '/mcp'],
      ] as const) {
        const res = await fetch(`${base}${path}`, { method });
        expect(res.status).toBe(404);
      }
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it('checks all non-system schemas for tables, views, sequences and functions in SQL isolation query', () => {
    expect(RESTRICTED_SQL_QUERY).toContain("n.nspname NOT IN ('pg_catalog', 'information_schema')");
    expect(RESTRICTED_SQL_QUERY).toContain("c.relkind IN ('r', 'p', 'v', 'm', 'f', 't')");
    expect(RESTRICTED_SQL_QUERY).toContain("c.relkind = 'S'");
    expect(RESTRICTED_SQL_QUERY).toContain('has_sequence_privilege');
    expect(RESTRICTED_SQL_QUERY).toContain('has_function_privilege');
    expect(RESTRICTED_SQL_QUERY).toContain('has_any_column_privilege');
  });
});
