// Exercise the emitted artifacts, not the source tree or a runtime feature flag.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isBuiltin } from 'node:module';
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
const modules = files(self).filter((file) => file.endsWith('.js') && !file.includes('/web/'));
const web = files(join(self, 'apps/web/dist')).filter((file) => file.endsWith('.js')).map(read).join('\n');
const { createCotejoApp } = await import('../dist-server/apps/server/src/app.js');
const app = createCotejoApp({ pool: {}, auth: {}, authPool: {}, allowedOrigins: [], webBaseUrl: 'http://localhost', draftSigningSecret: 'synthetic' });
const routes = [...new Set(app.routes.map(({ method, path }) => `${method} ${path}`))].sort();
for (const route of ['GET /api/health', 'POST /api/vault/credentials', 'POST /api/ingest/rcv', 'POST /api/auth/api-keys', 'ALL /mcp']) {
  assert.ok(routes.includes(route), `missing self-hosted control route: ${route}`);
}
for (const marker of ['Bóveda de Credenciales', '/api/vault/credentials', '/api/ingest/rcv', '/api/auth/sign-in/email']) {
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
const built = actual.map((name) => read(join(limited, name))).join('\n');
assert.ok(!/VaultPanel|VaultServicePort|registerVaultRoutes|VAULT_NOT_CONFIGURED|credential_secrets|Bóveda de Credenciales|better-auth|\/mcp\b/i.test(built));
assert.deepEqual([...new Set(built.match(/\/api\/[\w/-]+/g))], ['/api/health']);
console.log('limited-sync', { routes: ['GET /', 'GET /api/health'], modules: local, dependencies, artifacts: actual });

const marker = 'synthetic-rejected-marker';
function execute(entry, env, input = '') {
  const run = spawnSync(process.execPath, [join(limited, entry)], { env, input, encoding: 'utf8', timeout: 10000 });
  assert.ifError(run.error);
  assert.ok(!`${run.stdout}${run.stderr}`.includes(marker), 'rejected content was echoed');
  return run;
}
const message = { version: 1, caseId: '00000000-0000-4000-8000-000000000001', state: 'held', revision: 1, validUntil: '2026-12-01T10:00:00.000Z' };
assert.equal(execute('preflight.cjs', {}, JSON.stringify(message)).status, 0);
for (const input of [JSON.stringify({ ...message, destination: marker }), marker, ' '.repeat(1024) + JSON.stringify(message)]) {
  assert.equal(execute('preflight.cjs', {}, input).status, 1);
}
for (const name of ['VAULT_PRIVATE_KEY_PEM', 'VAULT_PUBLIC_KEY_PEM', 'VAULT_KEK_ID', 'VAULT_RUNTIME_PASSWORD',
  'DATABASE_VAULT_URL', 'DATABASE_AUTH_URL', 'AUTH_RUNTIME_PASSWORD', 'DATABASE_ADMIN_URL', 'COTEJO_ASSISTANT_LLM_URL']) {
  for (const value of ['', marker]) {
    const run = execute('server.cjs', { [name]: value });
    assert.equal(run.status, 1);
    assert.ok(run.stderr.includes(name), `expected refusal naming ${name}`);
  }
}
assert.match(execute('server.cjs', { COTEJO_PROFILE: 'self-hosted' }).stderr, /COTEJO_PROFILE/);
const wrongProfile = spawnSync(process.execPath, [join(self, 'apps/server/src/index.js')], {
  env: { COTEJO_PROFILE: 'limited-sync', DATABASE_URL: `postgres://[${marker}` }, encoding: 'utf8', timeout: 10000,
});
assert.equal(wrongProfile.status, 1);
assert.match(wrongProfile.stderr, /INCOMPATIBLE_SETTING: COTEJO_PROFILE/);
assert.match(execute('server.cjs', {}).stderr, /DATABASE_URL/);
assert.match(execute('server.cjs', { DATABASE_URL: `postgres://[${marker}` }).stderr, /SQL_CHECK_FAILED/);
console.log('limited-sync: strict offline preflight and incompatible configuration refusals passed');
