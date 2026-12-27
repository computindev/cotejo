# syntax=docker/dockerfile:1

# ---------------------------------------------------------------------------
# Stage 1: Builder (Compile Web UI + Production ESM Server Bundle)
# ---------------------------------------------------------------------------
FROM node:22-alpine AS builder

WORKDIR /app
ENV CI=true

RUN corepack enable && corepack prepare pnpm@10.34.10 --activate

# Copy workspace manifests, lockfile & TypeScript configs first for layer caching
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml turbo.json tsconfig.base.json tsconfig.server-build.json ./
COPY packages/core/package.json ./packages/core/package.json
COPY packages/db/package.json ./packages/db/package.json
COPY packages/adapters/package.json ./packages/adapters/package.json
COPY packages/mcp/package.json ./packages/mcp/package.json
COPY packages/cli/package.json ./packages/cli/package.json
COPY apps/server/package.json ./apps/server/package.json
COPY apps/web/package.json ./apps/web/package.json

RUN pnpm install --frozen-lockfile

# Copy workspace source & build/migration scripts
COPY packages ./packages
COPY apps ./apps
COPY scripts/build-server.mjs scripts/migrate-db.mjs ./scripts/

RUN pnpm build:web && REQUIRE_WEB_DIST=1 pnpm build:server

# ---------------------------------------------------------------------------
# Stage 2: Production-Only Dependencies (Zero devDependencies, Zero tsx/tsc)
# ---------------------------------------------------------------------------
FROM node:22-alpine AS prod-deps

WORKDIR /app
ENV CI=true

RUN corepack enable && corepack prepare pnpm@10.34.10 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/core/package.json ./packages/core/package.json
COPY packages/db/package.json ./packages/db/package.json
COPY packages/adapters/package.json ./packages/adapters/package.json
COPY packages/mcp/package.json ./packages/mcp/package.json
COPY packages/cli/package.json ./packages/cli/package.json
COPY apps/server/package.json ./apps/server/package.json
COPY apps/web/package.json ./apps/web/package.json

RUN pnpm install --prod --frozen-lockfile --ignore-scripts --filter @cotejo/server...

# ---------------------------------------------------------------------------
# Stage 3: Minimal Non-Root Runtime (Compiled ESM JS + Pruned Prod Deps Only)
# ---------------------------------------------------------------------------
FROM node:22-alpine AS runtime

WORKDIR /app
ENV NODE_ENV=production \
    PORT=4100

RUN addgroup -S cotejo && adduser -S -G cotejo cotejo

# Pruned production node_modules (zero devDependencies, zero tsx/typescript/vitest/playwright)
COPY --from=prod-deps --chown=cotejo:cotejo /app/package.json ./package.json
COPY --from=prod-deps --chown=cotejo:cotejo /app/node_modules ./node_modules
COPY --from=prod-deps --chown=cotejo:cotejo /app/packages/core/node_modules ./packages/core/node_modules
COPY --from=prod-deps --chown=cotejo:cotejo /app/packages/db/package.json ./packages/db/package.json
COPY --from=prod-deps --chown=cotejo:cotejo /app/packages/db/node_modules ./packages/db/node_modules
COPY --from=prod-deps --chown=cotejo:cotejo /app/packages/adapters/node_modules ./packages/adapters/node_modules
COPY --from=prod-deps --chown=cotejo:cotejo /app/packages/mcp/node_modules ./packages/mcp/node_modules
COPY --from=prod-deps --chown=cotejo:cotejo /app/apps/server/package.json ./apps/server/package.json
COPY --from=prod-deps --chown=cotejo:cotejo /app/apps/server/node_modules ./apps/server/node_modules

# Compiled ESM JS server + workspace packages + bundled Web UI (dist-server/apps/web/dist)
COPY --from=builder --chown=cotejo:cotejo /app/dist-server ./dist-server

# SQL migrations & idempotent migration runner (used by docker-compose.prod.yml `migrate` service)
COPY --from=builder --chown=cotejo:cotejo /app/packages/db/sql ./packages/db/sql
COPY --from=builder --chown=cotejo:cotejo /app/scripts/migrate-db.mjs ./scripts/migrate-db.mjs

USER cotejo

EXPOSE 4100

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 4100) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "dist-server/apps/server/src/index.js"]
