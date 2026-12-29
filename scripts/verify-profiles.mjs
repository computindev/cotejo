// Exercise the emitted artifacts, not the source tree or a runtime feature flag.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import net from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const self = join(root, 'dist-server');
const limited = join(root, 'dist/limited-sync');
const read = (file) => readFileSync(file, 'utf8');
function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules' && dir.startsWith(self)) return [];
    assert.ok(!entry.isSymbolicLink(), 'unexpected link in artifact');
    const path = join(dir, entry.name);
    return entry.isDirectory() ? files(path) : [path];
  });
}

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

const modules = files(self).filter((file) => file.endsWith('.js') && !file.includes('/web/'));
const web = files(join(self, 'apps/web/dist')).filter((file) => file.endsWith('.js')).map(read).join('\n');
const { createCotejoApp } = await import('../dist-server/apps/server/src/app.js');
const app = createCotejoApp({ pool: {}, auth: {}, authPool: {}, allowedOrigins: [], webBaseUrl: 'http://localhost', draftSigningSecret: 'synthetic' });
const routes = [...new Set(app.routes.map(({ method, path }) => `${method} ${path}`))].sort();
for (const route of ['GET /api/health', 'POST /api/vault/credentials', 'POST /api/ingest/rcv', 'POST /api/auth/api-keys', 'ALL /mcp']) {
  assert.ok(routes.includes(route), `missing self-hosted control route: ${route}`);
}
for (const marker of ['Bóveda de Credenciales', '/api/vault/credentials', '/api/uploads/commit', '/api/auth/sign-in/email']) {
  assert.ok(web.includes(marker), `missing self-hosted web marker: ${marker}`);
}
for (const name of ['vault-routes', 'pg-vault-port', 'vault-repo', 'egress-broker', 'ingest-service', 'auth']) {
  assert.ok(modules.some((file) => file.endsWith(`/${name}.js`)), `missing self-hosted module: ${name}`);
}
console.log('self-hosted', { routes, modules: modules.map((file) => file.slice(self.length + 1)).sort() });

const actual = files(limited).map((file) => file.slice(limited.length + 1)).sort();
assert.deepEqual(actual, ['index.html', 'preflight.cjs', 'server.cjs']);
const inventory = JSON.parse(read(join(root, 'dist/limited-inputs.json')));
const inputs = Object.keys(inventory.inputs);
const local = inputs.filter((file) => !file.includes('node_modules/')).sort();
assert.deepEqual(local, [
  'apps/server/limited/preflight.ts', 'apps/server/limited/server.ts',
  'disabled:pg-native', 'packages/core/src/sync-status.ts', 'packages/db/src/client.ts',
]);
const dependencies = [...new Set(inputs.filter((file) => file.includes('node_modules/'))
  .map((file) => file.split('node_modules/').at(-1).split('/')[0]))].sort();
assert.deepEqual(dependencies, [
  'pg', 'pg-cloudflare', 'pg-connection-string', 'pg-int8', 'pg-pool', 'pg-protocol', 'pg-types', 'pgpass',
  'postgres-array', 'postgres-bytea', 'postgres-date', 'postgres-interval', 'split2', 'xtend', 'zod',
]);
for (const output of Object.values(inventory.outputs)) {
  for (const dep of output.imports) assert.ok(isBuiltin(dep.path), `unexpected dependency: ${dep.path}`);
}
const html = read(join(limited, 'index.html'));
assert.match(html, /Sincronización limitada/);
assert.doesNotMatch(html, /<form|<input|<script|vault|bóveda|\/api\//i);
const serverBundle = read(join(limited, 'server.cjs'));
const built = actual.map((name) => read(join(limited, name))).join('\n');
assert.ok(!/VaultPanel|VaultServicePort|registerVaultRoutes|VAULT_NOT_CONFIGURED|credential_secrets|Bóveda de Credenciales|better-auth|\/mcp\b/i.test(built));
assert.deepEqual([...new Set(built.match(/\/api\/[\w/-]+/g))], ['/api/health']);

// Inspect the compiled server.ts chunk for hidden routes, non-loopback binds or disk writes.
const serverChunkStart = serverBundle.indexOf('// apps/server/limited/server.ts');
assert.ok(serverChunkStart >= 0, 'missing compiled limited server chunk marker');
const serverChunk = serverBundle.slice(serverChunkStart);
const quotedPathLiterals = [...new Set(
  Array.from(serverChunk.matchAll(/(['"`])(\/[^'"`\s]*)\1/g), (m) => m[2]),
)].sort();
assert.deepEqual(quotedPathLiterals, ['/', '/api/health'], `unexpected path literals in limited server: ${quotedPathLiterals.join(', ')}`);
assert.doesNotMatch(serverChunk, /['"`](?:0\.0\.0\.0|::)['"`]/, 'non-loopback bind literal found in limited server');
assert.doesNotMatch(serverChunk, /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|openSync)\b/, 'disk write API found in limited server');

// Load the compiled artifact and derive route inventory directly from its route table.
const cjsRequire = createRequire(import.meta.url);
const limitedServerModule = cjsRequire(join(limited, 'server.cjs'));
assert.equal(limitedServerModule.LIMITED_BIND_HOST, '127.0.0.1');
const limitedRoutes = limitedServerModule.LIMITED_ROUTES.map(({ method, path }) => `${method} ${path}`).sort();
assert.deepEqual(limitedRoutes, [...limitedServerModule.LIMITED_ROUTE_INVENTORY]);
assert.deepEqual(limitedRoutes, ['GET /', 'GET /api/health']);

// Exercise the compiled route dispatcher and loopback-only binding on an ephemeral port.
const probeServer = await limitedServerModule.listenLimitedServer(0, 'limited-sync', readFileSync(join(limited, 'index.html')));
try {
  const addr = probeServer.address();
  assert.ok(addr && typeof addr === 'object');
  assert.equal(addr.address, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  assert.deepEqual(await (await fetch(`${base}/api/health`)).json(), { ok: true, profile: 'limited-sync' });
  assert.match(await (await fetch(`${base}/`)).text(), /Sincronización limitada/);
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
    ['GET', '/api/health?x=1'],
    ['GET', '/vault'],
    ['POST', '/vault'],
    ['POST', '/api/vault/credentials'],
    ['POST', '/mcp'],
    ['GET', '/mcp'],
  ]) {
    const res = await fetch(`${base}${path}`, { method });
    assert.equal(res.status, 404, `expected 404 for ${method} ${path}, got ${res.status}`);
  }
  await assertTcpRefused('127.0.0.2', addr.port);
} finally {
  await new Promise((resolve, reject) => probeServer.close((err) => (err ? reject(err) : resolve())));
}

console.log('limited-sync', { routes: limitedRoutes, bindHost: limitedServerModule.LIMITED_BIND_HOST, modules: local, dependencies, artifacts: actual });

const marker = 'synthetic-rejected-marker';
function execute(entry, env, input = '') {
  const run = spawnSync(process.execPath, [join(limited, entry)], { env, input, encoding: 'utf8', timeout: 10000 });
  assert.ifError(run.error);
  assert.ok(!`${run.stdout}${run.stderr}`.includes(marker), 'rejected content was echoed');
  return run;
}

// Strict canonical JSON preflight checks (no duplicate keys, rounded numbers, BOM, escapes or extra bytes).
const message = { version: 1, caseId: '00000000-0000-4000-8000-000000000001', state: 'held', revision: 1, validUntil: '2026-12-01T10:00:00.000Z' };
const canonicalMessage = JSON.stringify(message);
assert.equal(execute('preflight.cjs', {}, canonicalMessage).status, 0);
for (const input of [
  JSON.stringify({ ...message, destination: marker }),
  `{"caseId":"clave: ${marker}","version":1,"caseId":"00000000-0000-4000-8000-000000000001","state":"held","revision":1,"validUntil":"2026-12-01T10:00:00.000Z"}`,
  `{"version":1,"caseId":"00000000-0000-4000-8000-000000000001","state":{"password":"${marker}"},"state":"held","revision":1,"validUntil":"2026-12-01T10:00:00.000Z"}`,
  '{"version":1,"caseId":"00000000-0000-4000-8000-000000000001","state":"held","revision":1.00000000000000000000761112228,"validUntil":"2026-12-01T10:00:00.000Z"}',
  '{"version":1,"caseId":"00000000-0000-4000-8000-000000000001","state":"\\u0068eld","revision":1,"validUntil":"2026-12-01T10:00:00.000Z"}',
  '{"caseId":"00000000-0000-4000-8000-000000000001","version":1,"state":"held","revision":1,"validUntil":"2026-12-01T10:00:00.000Z"}',
  Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(canonicalMessage, 'utf8')]),
  ` ${canonicalMessage}`,
  `${canonicalMessage}\n`,
  marker,
  ' '.repeat(1024) + canonicalMessage,
]) {
  assert.equal(execute('preflight.cjs', {}, input).status, 1);
}

// Strict environment variable allowlist: reject third-party, admin, vault, auth, draft, KEK and PG vars.
for (const name of [
  'VAULT_PRIVATE_KEY_PEM', 'VAULT_PUBLIC_KEY_PEM', 'VAULT_KEK_ID', 'VAULT_RUNTIME_PASSWORD',
  'DATABASE_VAULT_URL', 'DATABASE_AUTH_URL', 'AUTH_RUNTIME_PASSWORD', 'DATABASE_ADMIN_URL',
  'COTEJO_ASSISTANT_LLM_URL', 'BETTER_AUTH_SECRET', 'BETTER_AUTH_URL', 'DRAFT_SIGNING_SECRET', 'APP_KEK',
  'SII_CLAVE_TRIBUTARIA', 'SII_CERT_PRIVATE_KEY', 'BANCO_CHILE_CLIENT_SECRET', 'BANK_PASSWORD',
  'POSTGRES_PASSWORD', 'APP_RUNTIME_PASSWORD', 'DISPATCHER_PASSWORD', 'COTEJO_API_KEY', 'COTEJO_SIGNING_SECRET',
  'PGPASSWORD', 'PGSSLKEY', 'PGPASSFILE', 'HOME', 'NODE_OPTIONS', 'UNLISTED_CUSTOM_VAR',
]) {
  for (const value of ['', marker]) {
    const run = execute('server.cjs', { [name]: value });
    assert.equal(run.status, 1);
    assert.ok(run.stderr.includes(`INCOMPATIBLE_SETTING: ${name}`), `expected refusal naming ${name}, got: ${run.stderr}`);
  }
}

// Positive check: allowed OS variables do not trigger INCOMPATIBLE_SETTING.
const allowedOsRun = execute('server.cjs', {
  PATH: '/usr/bin',
  TZ: 'UTC',
  LANG: 'C.UTF-8',
  LC_ALL: 'C.UTF-8',
  LC_CTYPE: 'C.UTF-8',
  TMPDIR: '/tmp',
  PWD: '/',
  TERM: 'dumb',
});
assert.equal(allowedOsRun.status, 1);
assert.match(allowedOsRun.stderr, /MISSING_SETTING: DATABASE_URL/);

// Profile, port and DATABASE_URL parameter allowlist checks.
for (const badProfile of ['self-hosted', '']) {
  const run = execute('server.cjs', { COTEJO_PROFILE: badProfile });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /INCOMPATIBLE_SETTING: COTEJO_PROFILE/);
}
for (const badPort of ['0', '65536', 'abc', '-1']) {
  const run = execute('server.cjs', {
    DATABASE_URL: 'postgres://app_runtime:synthetic@127.0.0.1:5439/cotejo_limited',
    PORT: badPort,
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /INVALID_SETTING: PORT/);
}
const baseDb = 'postgres://app_runtime:synthetic@127.0.0.1:5439/cotejo_limited';
for (const badDbUrl of [
  `${baseDb}?sslmode=disable&sslkey=/ruta/${marker}.key`,
  `${baseDb}?sslcert=/ruta/${marker}.crt`,
  `${baseDb}?sslrootcert=/ruta/${marker}.pem`,
  `${baseDb}?passfile=/ruta/${marker}.pgpass`,
  `${baseDb}?options=-c%20search_path=${marker}`,
  `${baseDb}?service=${marker}`,
  `${baseDb}?host=/tmp/${marker}`,
  `${baseDb}?%73slkey=/ruta/${marker}.key`,
  `${baseDb}?sslmode=${marker}`,
  `${baseDb}?sslmode=disable&sslmode=require`,
  `${baseDb}?connect_timeout=0`,
  `${baseDb}#${marker}`,
]) {
  const run = execute('server.cjs', { DATABASE_URL: badDbUrl });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /INCOMPATIBLE_SETTING: DATABASE_URL parameter/);
}

const wrongProfile = spawnSync(process.execPath, [join(self, 'apps/server/src/index.js')], {
  env: { COTEJO_PROFILE: 'limited-sync', DATABASE_URL: `postgres://[${marker}` }, encoding: 'utf8', timeout: 10000,
});
assert.equal(wrongProfile.status, 1);
assert.match(wrongProfile.stderr, /INCOMPATIBLE_SETTING: COTEJO_PROFILE/);
assert.match(execute('server.cjs', {}).stderr, /DATABASE_URL/);
assert.match(execute('server.cjs', { DATABASE_URL: `postgres://[${marker}` }).stderr, /SQL_CHECK_FAILED/);
console.log('limited-sync: strict canonical preflight, route table, loopback bind and config refusals passed');
