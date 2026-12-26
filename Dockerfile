# syntax=docker/dockerfile:1

# ---------------------------------------------------------------------------
# Stage 1: Builder (Node 22 Alpine + pnpm 10.34.10)
# ---------------------------------------------------------------------------
FROM node:22-alpine AS builder

WORKDIR /app
ENV CI=true

RUN corepack enable && corepack prepare pnpm@10.34.10 --activate

# Copy workspace manifests & lockfile first for layer caching
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml turbo.json tsconfig.base.json ./
COPY packages/core/package.json ./packages/core/package.json
COPY packages/db/package.json ./packages/db/package.json
COPY packages/adapters/package.json ./packages/adapters/package.json
COPY packages/mcp/package.json ./packages/mcp/package.json
COPY packages/cli/package.json ./packages/cli/package.json
COPY apps/server/package.json ./apps/server/package.json
COPY apps/web/package.json ./apps/web/package.json

RUN pnpm install --frozen-lockfile

# Copy workspace source & build single-origin Web UI bundle
COPY packages ./packages
COPY apps ./apps
COPY scripts/migrate-db.mjs ./scripts/migrate-db.mjs

RUN pnpm build:web

# ---------------------------------------------------------------------------
# Stage 2: Minimal Non-Root Runtime (Single-Origin Server + Built Web UI)
# ---------------------------------------------------------------------------
FROM node:22-alpine AS runtime

WORKDIR /app
ENV NODE_ENV=production \
    PORT=4100

RUN addgroup -S cotejo && adduser -S -G cotejo cotejo

COPY --from=builder --chown=cotejo:cotejo /app/package.json ./package.json
COPY --from=builder --chown=cotejo:cotejo /app/pnpm-workspace.yaml ./pnpm-workspace.yaml
COPY --from=builder --chown=cotejo:cotejo /app/tsconfig.base.json ./tsconfig.base.json
COPY --from=builder --chown=cotejo:cotejo /app/node_modules ./node_modules
COPY --from=builder --chown=cotejo:cotejo /app/packages ./packages
COPY --from=builder --chown=cotejo:cotejo /app/apps/server ./apps/server
COPY --from=builder --chown=cotejo:cotejo /app/apps/web/dist ./apps/web/dist
COPY --from=builder --chown=cotejo:cotejo /app/scripts/migrate-db.mjs ./scripts/migrate-db.mjs

USER cotejo

EXPOSE 4100

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 4100) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["./apps/server/node_modules/.bin/tsx", "apps/server/src/index.ts"]
