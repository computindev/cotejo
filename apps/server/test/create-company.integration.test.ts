import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { computeRutDv } from '@cotejo/adapters';
import { assertRuntimeRole, createPool } from '@cotejo/db';
import { createCotejoApp } from '../src/app.js';
import { createCotejoAuth } from '../src/auth.js';
import { siiCessionsTxt } from './sii-fixtures.js';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';
const AUTH_URL =
  process.env.DATABASE_AUTH_URL ??
  'postgres://auth_runtime:auth_runtime_dev_only@127.0.0.1:5439/cotejo_dev';

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORIGIN = 'http://127.0.0.1:4100';
const PASSWORD = 'Clave-de-Prueba-2026!';

type Json = Record<string, any>;

/** Runs the command the way an operator does: its own process, password through stdin. */
async function createCompany(
  args: string[],
  { password = PASSWORD, env = {} }: { password?: string; env?: Record<string, string> } = {},
) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/create-company.ts', ...args], {
    cwd: SERVER_DIR,
    env: { ...process.env, DATABASE_ADMIN_URL: ADMIN_URL, DATABASE_AUTH_URL: AUTH_URL, ...env },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  // A refusal can exit before it reads stdin.
  child.stdin.on('error', () => {});
  child.stdin.end(`${password}\n`);
  const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
  expect(stdout + stderr).not.toContain(password);
  return { code, json: JSON.parse(code === 0 ? stdout : stderr) as Json };
}

function randomRut(): string {
  const body = String(crypto.randomInt(60_000_000, 99_999_999));
  return `${body}-${computeRutDv(body)}`;
}

function person() {
  return `cfo-${crypto.randomUUID()}@empresa.test`;
}

function options(rut: string, email: string, extra: Record<string, string> = {}) {
  const flags = { rut, name: 'Empresa Real SpA', email, 'user-name': 'Persona Real', role: 'cfo', ...extra };
  return [...Object.entries(flags).flatMap(([flag, value]) => [`--${flag}`, value]), '--password-stdin'];
}

describe('company:create (operator command, PG17)', () => {
  let adminPool: pg.Pool;
  let runtimePool: pg.Pool;
  let authPool: pg.Pool;
  let app: ReturnType<typeof createCotejoApp>;

  beforeAll(async () => {
    adminPool = createPool(ADMIN_URL);
    runtimePool = createPool(RUNTIME_URL);
    authPool = createPool(AUTH_URL);
    await assertRuntimeRole(runtimePool);
    await assertRuntimeRole(authPool, 'auth_runtime');
    app = createCotejoApp({
      pool: runtimePool,
      authPool,
      auth: createCotejoAuth({
        authPool,
        secret: 'company-create-auth-secret-32-chars!',
        baseURL: ORIGIN,
        trustedOrigins: [ORIGIN],
      }),
      allowedOrigins: [ORIGIN],
      webBaseUrl: ORIGIN,
      draftSigningSecret: 'company-create-draft-secret-32-chars',
    });
  });

  afterAll(() => Promise.all([adminPool.end(), runtimePool.end(), authPool.end()]));

  async function signIn(email: string, password = PASSWORD) {
    const headers = { 'content-type': 'application/json', origin: ORIGIN };
    const res = await app.request('/api/auth/sign-in/email', {
      method: 'POST', headers, body: JSON.stringify({ email, password }),
    });
    const cookie = res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const request = async (url: string, body?: unknown) => {
      const reply = await app.request(url, {
        headers: { ...headers, cookie, accept: 'application/json, text/event-stream' },
        ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
      });
      return { status: reply.status, json: (await reply.json()) as Json };
    };
    return { status: res.status, request };
  }

  async function rows(rut: string, email: string) {
    const { rows: found } = await authPool.query<{ companies: number; users: number; memberships: number }>(
      `SELECT (SELECT count(*)::int FROM tax_identifiers WHERE value = $1) AS companies,
              (SELECT count(*)::int FROM "user" WHERE email = $2) AS users,
              (SELECT count(*)::int FROM tenant_memberships tm JOIN "user" u ON u.id = tm.user_id
                WHERE u.email = $2) AS memberships`,
      [rut, email],
    );
    return found[0];
  }

  it('creates an empty company whose user can sign in, upload files and get an answer', async () => {
    const rut = randomRut();
    const email = person();
    const created = await createCompany(options(rut, email.toUpperCase()));
    expect(created).toMatchObject({
      code: 0,
      json: {
        ok: true,
        company: { rut, status: 'created' },
        user: { email, status: 'created' },
        membership: { role: 'cfo', status: 'created' },
      },
    });

    const { request } = await signIn(email);
    expect((await request('/api/session')).json).toMatchObject({
      activeScope: { legalName: 'Empresa Real SpA', rut },
      memberships: [{ role: 'cfo' }],
    });
    expect((await request('/api/semaforo')).json.summary.totalCount).toBe(0);

    const upload = async (filename: string, content: string, extra: Json = {}) => {
      const file = { filename, contentBase64: Buffer.from(content).toString('base64') };
      const preview = (await request('/api/uploads/preview', file)).json;
      expect(preview).toMatchObject({ canCommit: true, entity: { rut } });
      return request('/api/uploads/commit', {
        ...file, expectedSha256: preview.file.payloadSha256, expectedKind: preview.file.kind,
        expectedTenantId: preview.tenantId, expectedLegalEntityId: preview.legalEntityId, ...extra,
      });
    };
    const header = 'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Fecha Recepcion;Monto Total';
    const purchases = await upload(
      `RCV_COMPRA_REGISTRO_${rut}_202611.csv`,
      [header, '33;76.086.428-5;Logistica Austral SpA;101;01/11/2026;01/11/2026;1000000'].join('\n'),
    );
    expect(purchases.status).toBe(200);
    const cessions = await upload('cesiones.txt', siiCessionsTxt([], { rut }), {
      downloadedAt: new Date().toISOString(), attestComplete: true,
    });
    expect(cessions.json.status).toBe('complete');
    const statement = await upload(
      'cartola.csv',
      ['Fecha;Descripcion;Cargo;Abono;RUT;Folio;ID Operacion', '02/11/2026;Abono inicial;0;500000;;;OP-1'].join('\n'),
    );
    expect(statement.json.status).toBe('complete');

    const answer = await request('/mcp', {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_semaforo', arguments: {} },
    });
    expect(JSON.parse(answer.json.result.content[0].text).items).toMatchObject([
      { folio: '101', readiness: { light: 'verde', state: 'por_aprobar' } },
    ]);

    // Also accepts the separated document_contributor role introduced in migration 020.
    const contributorEmail = person();
    expect(
      await createCompany(options(rut, contributorEmail, { role: 'document_contributor' })),
    ).toMatchObject({
      code: 0,
      json: {
        company: { rut, status: 'reused' },
        user: { email: contributorEmail, status: 'created' },
        membership: { role: 'document_contributor', status: 'created' },
      },
    });
    const contributor = await signIn(contributorEmail);
    expect(contributor.status).toBe(200);
    expect((await contributor.request('/api/session')).json.memberships).toMatchObject([
      { role: 'document_contributor' },
    ]);
  });

  it('can be repeated, completes a partial run, and never changes a password or role', async () => {
    const rut = randomRut();
    const email = person();
    // A run that stopped after creating the company.
    const tenantId = crypto.randomUUID();
    const legalEntityId = crypto.randomUUID();
    await adminPool.query('INSERT INTO tenants (id, name) VALUES ($1, $2)', [tenantId, 'Empresa Real SpA']);
    await adminPool.query('INSERT INTO legal_entities (tenant_id, id, legal_name) VALUES ($1, $2, $3)', [
      tenantId, legalEntityId, 'Empresa Real SpA',
    ]);
    await adminPool.query(
      `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value) VALUES ($1, $2, $3, 'CL_RUT', $4)`,
      [tenantId, legalEntityId, crypto.randomUUID(), rut],
    );
    expect(await createCompany(options(rut, email))).toMatchObject({
      code: 0,
      json: {
        company: { tenantId, legalEntityId, status: 'reused' },
        user: { status: 'created' },
        membership: { status: 'created' },
      },
    });

    const once = { companies: 1, users: 1, memberships: 1 };
    expect(await rows(rut, email)).toEqual(once);
    expect(await createCompany(options(rut, email), { password: 'Otra-Clave-2026!' })).toMatchObject({
      code: 0,
      json: { company: { status: 'reused' }, user: { status: 'reused' }, membership: { status: 'reused' } },
    });
    expect(await createCompany(options(rut, email, { role: 'owner' }))).toMatchObject({
      code: 1, json: { code: 'ROLE_ALREADY_SET' },
    });
    expect(await rows(rut, email)).toEqual(once);
    expect((await signIn(email, 'Otra-Clave-2026!')).status).toBe(401);
    const { request } = await signIn(email);
    expect((await request('/api/session')).json.memberships).toMatchObject([{ role: 'cfo' }]);
  });

  /**
   * Holds the first lock, starts every run, waits until all of them are stopped at one of `locks`,
   * then lets them go. Only these locks count: other tests and servers share the database.
   */
  async function runTogether(locks: string[], runs: string[][], beforeRelease = async () => {}) {
    const holder = await adminPool.connect();
    try {
      await holder.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [locks[0]]);
      const results = Promise.all(runs.map((args) => createCompany(args)));
      await expect.poll(async () => {
        const { rows: found } = await holder.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_locks l JOIN unnest($1::text[]) AS own(key)
               ON (l.classid::bigint << 32) | l.objid::bigint = hashtextextended(own.key, 0)
            WHERE l.locktype = 'advisory' AND l.objsubid = 1 AND NOT l.granted`,
          [locks],
        );
        return found[0]!.n;
      }, { timeout: 30_000 }).toBe(runs.length);
      await beforeRelease();
      await holder.query('SELECT pg_advisory_unlock_all()');
      return await results;
    } finally {
      holder.release(true);
    }
  }

  const locksOf = (rut: string, email: string) => [`cotejo:company:${rut}`, `cotejo:user:${email}`];

  it('two identical runs at once end as one created and one reused, with or without an existing user', async () => {
    const rut = randomRut();
    const email = person();
    const outcomes = (results: Array<{ code: number | null; json: Json }>) =>
      results
        .map(({ code, json }) => [code, json.company?.status, json.user?.status, json.membership?.status])
        .sort();
    expect(outcomes(await runTogether(locksOf(rut, email), [options(rut, email), options(rut, email)]))).toEqual([
      [0, 'created', 'created', 'created'],
      [0, 'reused', 'reused', 'reused'],
    ]);
    expect(await rows(rut, email)).toEqual({ companies: 1, users: 1, memberships: 1 });
    expect((await signIn(email)).status).toBe(200);

    const second = randomRut();
    const existing = [...options(second, email), '--existing-user'];
    expect(outcomes(await runTogether(locksOf(second, email), [existing, existing]))).toEqual([
      [0, 'created', 'reused', 'created'],
      [0, 'reused', 'reused', 'reused'],
    ]);
    expect(await rows(second, email)).toEqual({ companies: 1, users: 1, memberships: 2 });
  });

  it('never refuses on what it sees while an identical run is still finishing', async () => {
    const rut = randomRut();
    const email = person();
    const [tenantId, legalEntityId, userId] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    // What a run sees if it looks for the company before the other one commits, and for the user after.
    await authPool.query('INSERT INTO "user" (id, name, email) VALUES ($1, $2, $3)', [userId, 'Persona Real', email]);
    const [result] = await runTogether([`cotejo:user:${email}`], [options(rut, email)], async () => {
      await adminPool.query('INSERT INTO tenants (id, name) VALUES ($1, $2)', [tenantId, 'Empresa Real SpA']);
      await adminPool.query('INSERT INTO legal_entities (tenant_id, id, legal_name) VALUES ($1, $2, $3)', [
        tenantId, legalEntityId, 'Empresa Real SpA',
      ]);
      await adminPool.query(
        `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value) VALUES ($1, $2, $3, 'CL_RUT', $4)`,
        [tenantId, legalEntityId, crypto.randomUUID(), rut],
      );
      await authPool.query(
        `INSERT INTO tenant_memberships (id, user_id, tenant_id, legal_entity_id, role) VALUES ($1, $2, $3, $4, 'cfo')`,
        [crypto.randomUUID(), userId, tenantId, legalEntityId],
      );
    });
    expect(result).toMatchObject({
      code: 0,
      json: {
        company: { tenantId, legalEntityId, status: 'reused' },
        user: { id: userId, status: 'reused' },
        membership: { status: 'reused' },
      },
    });
    expect(await rows(rut, email)).toEqual({ companies: 1, users: 1, memberships: 1 });
  });

  it('keeps the role and existing-email refusals when both runs start together', async () => {
    const rut = randomRut();
    const email = person();
    const results = await runTogether(locksOf(rut, email), [
      options(rut, email), options(rut, email, { role: 'owner' }),
    ]);
    expect(results.map((r) => r.code).sort()).toEqual([0, 1]);
    expect(results.find((r) => r.code === 1)!.json.code).toBe('ROLE_ALREADY_SET');
    expect(await rows(rut, email)).toEqual({ companies: 1, users: 1, memberships: 1 });

    // One new email for two companies: the loser must not leave its company behind.
    const shared = person();
    const ruts = [randomRut(), randomRut()];
    const race = await runTogether([`cotejo:user:${shared}`], ruts.map((each) => options(each, shared)));
    const loser = race.findIndex((r) => r.code === 1);
    expect(race[loser]!.json.code).toBe('EMAIL_ALREADY_EXISTS');
    expect(await rows(ruts[loser]!, shared)).toEqual({ companies: 0, users: 1, memberships: 1 });
    expect(await rows(ruts[1 - loser]!, shared)).toEqual({ companies: 1, users: 1, memberships: 1 });
  });

  it('refuses another name for the same RUT, and an existing email unless it is confirmed', async () => {
    const rut = randomRut();
    const email = person();
    expect((await createCompany(options(rut, email))).code).toBe(0);
    expect(await createCompany(options(rut, person(), { name: 'Otra Empresa SpA' }))).toMatchObject({
      code: 1, json: { code: 'RUT_ALREADY_EXISTS' },
    });

    const second = randomRut();
    expect(await createCompany(options(second, email))).toMatchObject({
      code: 1, json: { code: 'EMAIL_ALREADY_EXISTS' },
    });
    expect(await rows(second, email)).toEqual({ companies: 0, users: 1, memberships: 1 });

    const stranger = person();
    expect(await createCompany([...options(second, stranger), '--existing-user'])).toMatchObject({
      code: 1, json: { code: 'USER_NOT_FOUND' },
    });
    expect(await rows(second, stranger)).toEqual({ companies: 0, users: 0, memberships: 0 });

    expect(await createCompany([...options(second, email), '--existing-user'])).toMatchObject({
      code: 0, json: { company: { status: 'created' }, user: { status: 'reused' }, membership: { status: 'created' } },
    });
    expect((await signIn(email)).status).toBe(200);
  });

  it('checks everything it can before connecting, and never echoes a password typed as an argument', async () => {
    const offline = { DATABASE_ADMIN_URL: 'postgres://x@127.0.0.1:1/x', DATABASE_AUTH_URL: 'postgres://x@127.0.0.1:1/x' };
    for (const rut of ['1-9', '76111222-K', '76.111222-8', '076111222-8', 'x76111222-8', '']) {
      expect(await createCompany(options(rut, person()), { env: offline })).toMatchObject({
        code: 1, json: { code: 'INVALID_RUT' },
      });
    }
    for (const typed of [['--password', PASSWORD], [`--password=${PASSWORD}`], [PASSWORD]]) {
      expect(await createCompany([...options(randomRut(), person()), ...typed], { env: offline })).toMatchObject({
        code: 1, json: { code: 'INVALID_ARGUMENTS' },
      });
    }
    expect(await createCompany(options(randomRut(), person(), { role: 'approver' }), { env: offline })).toMatchObject({
      code: 1, json: { code: 'INVALID_ARGUMENTS' },
    });
    expect(
      await createCompany(options(randomRut(), person()), {
        env: { NODE_ENV: 'production', DATABASE_ADMIN_URL: '', DATABASE_AUTH_URL: '' },
      }),
    ).toMatchObject({ code: 1, json: { code: 'DATABASE_URLS_REQUIRED' } });

    const rut = randomRut();
    const email = person();
    expect(await createCompany(options(rut, email), { password: 'corta' })).toMatchObject({
      code: 1, json: { code: 'INVALID_PASSWORD' },
    });
    expect(await rows(rut, email)).toEqual({ companies: 0, users: 0, memberships: 0 });
  });
});
