import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { assertRuntimeRole, createPool } from '@cotejo/db';
import { createCotejoApp } from './app.js';
import { createCotejoAuth } from './auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIST_DIR = path.resolve(__dirname, '../../web/dist');
const WEB_INDEX_HTML = path.join(WEB_DIST_DIR, 'index.html');

const PORT = Number(process.env.PORT ?? 4100);
const DATABASE_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';
const DATABASE_AUTH_URL =
  process.env.DATABASE_AUTH_URL ??
  'postgres://auth_runtime:auth_runtime_dev_only@127.0.0.1:5439/cotejo_dev';
const WEB_BASE_URL = process.env.WEB_BASE_URL ?? 'http://localhost:5173';
const BETTER_AUTH_URL = process.env.BETTER_AUTH_URL ?? `http://127.0.0.1:${PORT}`;
const BETTER_AUTH_SECRET =
  process.env.BETTER_AUTH_SECRET ??
  'cotejo-dev-better-auth-secret-change-in-prod-32bytes!';
const DRAFT_SIGNING_SECRET =
  process.env.DRAFT_SIGNING_SECRET ?? 'cotejo-dev-draft-secret-change-in-prod!';

const allowedOrigins = Array.from(
  new Set([
    WEB_BASE_URL.replace(/\/$/, ''),
    BETTER_AUTH_URL.replace(/\/$/, ''),
    `http://localhost:${PORT}`,
    `http://127.0.0.1:${PORT}`,
  ]),
);

const pool = createPool(DATABASE_URL);
const authPool = createPool(DATABASE_AUTH_URL);

// Verify least-privilege non-superuser DB roles at startup
await assertRuntimeRole(pool, 'app_runtime');
await assertRuntimeRole(authPool, 'auth_runtime');

const auth = createCotejoAuth({
  authPool,
  secret: BETTER_AUTH_SECRET,
  baseURL: BETTER_AUTH_URL,
  trustedOrigins: allowedOrigins,
});

const app = createCotejoApp({
  pool,
  auth,
  authPool,
  allowedOrigins,
  webBaseUrl: WEB_BASE_URL,
  draftSigningSecret: DRAFT_SIGNING_SECRET,
});

// Single-origin SPA serving when apps/web/dist has been built
const hasWebDist = fs.existsSync(WEB_INDEX_HTML);
if (hasWebDist) {
  const staticHandler = serveStatic({ root: WEB_DIST_DIR });

  app.get('*', async (c, next) => {
    const reqPath = c.req.path;
    if (
      reqPath === '/api' ||
      reqPath.startsWith('/api/') ||
      reqPath === '/mcp' ||
      reqPath.startsWith('/mcp/')
    ) {
      return next();
    }

    const staticResponse = await staticHandler(c, async () => {});
    if (staticResponse) {
      return staticResponse;
    }
    if (c.finalized) {
      return c.res;
    }

    const indexHtml = await fs.promises.readFile(WEB_INDEX_HTML, 'utf8');
    return c.html(indexHtml);
  });
}

serve({ fetch: app.fetch, port: PORT }, (info) => {
  console.log(`Cotejo API + MCP server listening on http://127.0.0.1:${info.port}`);
  console.log('Auth: Better-auth local PG17 sessions (auth_runtime) + scoped MCP API keys');
  if (hasWebDist) {
    console.log(`Single-origin Web UI enabled (serving ${WEB_DIST_DIR})`);
  }
});
