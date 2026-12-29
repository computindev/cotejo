import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { assertRuntimeRole, createPool } from '@cotejo/db';
import { generateReceiptSigningKeyPair } from '@cotejo/adapters';
import { createCotejoApp } from './app.js';
import { createCotejoAuth } from './auth.js';
import { createPgVaultServicePort } from './pg-vault-port.js';
import { resolveServerRuntimeConfig } from './runtime-config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIST_DIR = path.resolve(__dirname, '../../web/dist');
const WEB_INDEX_HTML = path.join(WEB_DIST_DIR, 'index.html');

const config = resolveServerRuntimeConfig(process.env);

const pool = createPool(config.databaseUrl);
const authPool = createPool(config.databaseAuthUrl);

// Verify least-privilege non-superuser DB roles at startup
await assertRuntimeRole(pool, 'app_runtime');
await assertRuntimeRole(authPool, 'auth_runtime');

const auth = createCotejoAuth({
  authPool,
  secret: config.betterAuthSecret,
  baseURL: config.betterAuthUrl,
  trustedOrigins: config.allowedOrigins,
});

const vault = config.vaultPublicKeyPem
  ? createPgVaultServicePort({
      authPool,
      publicKeyPem: config.vaultPublicKeyPem,
      kekId: config.vaultKekId,
    })
  : undefined;

const receiptKeyring =
  config.receiptKeyring ??
  (!config.isProduction
    ? (() => {
        const ephemeral = generateReceiptSigningKeyPair({
          kid: 'dev-ephemeral-ed25519-v1',
          validFrom: '2026-01-01T00:00:00.000Z',
        });
        return {
          activeKey: {
            kid: ephemeral.kid,
            privateKeyPem: ephemeral.privateKeyPem,
            validFrom: ephemeral.validFrom,
          },
        };
      })()
    : null);

const app = createCotejoApp({
  pool,
  auth,
  authPool,
  allowedOrigins: config.allowedOrigins,
  webBaseUrl: config.webBaseUrl,
  draftSigningSecret: config.draftSigningSecret,
  draftLinkSecret: config.draftLinkSecret,
  demoMode: !config.isProduction,
  ...(config.assistantLlm ? { assistantLlm: config.assistantLlm } : {}),
  onEvent: (event) => {
    // Strictly redacted PII-free JSON telemetry (zero OTel dependencies)
    process.stdout.write(`${JSON.stringify(event)}\n`);
  },
  ...(vault ? { vault } : {}),
  ...(receiptKeyring ? { receiptKeyring } : {}),
});

// Single-origin SPA serving when apps/web/dist has been built (index.html cached once at startup)
const hasWebDist = fs.existsSync(WEB_INDEX_HTML);
const cachedIndexHtml = hasWebDist ? fs.readFileSync(WEB_INDEX_HTML, 'utf8') : null;
if (hasWebDist && cachedIndexHtml !== null) {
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

    return c.html(cachedIndexHtml);
  });
}

const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`Cotejo API + MCP server listening on http://127.0.0.1:${info.port}`);
  console.log('Auth: Better-auth local PG17 sessions (auth_runtime) + scoped MCP API keys');
  if (vault) {
    console.log('Credential Vault: PostgreSQL 17 public-key envelope adapter enabled');
  }
  if (hasWebDist) {
    console.log(`Single-origin Web UI enabled (serving ${WEB_DIST_DIR})`);
  }
});

let shuttingDown = false;
function gracefulShutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}; draining HTTP server and PostgreSQL pools...`);

  const forceTimer = setTimeout(() => {
    void Promise.allSettled([pool.end(), authPool.end()]).finally(() => {
      process.exit(1);
    });
  }, 10_000);
  forceTimer.unref();

  server.close(() => {
    clearTimeout(forceTimer);
    void Promise.allSettled([pool.end(), authPool.end()]).finally(() => {
      process.exit(0);
    });
  });
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
