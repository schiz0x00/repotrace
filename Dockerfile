# syntax=docker/dockerfile:1

# Repotrace: single image serving both the Next.js app and the worker (tsx
# runtime-compiled from src/). Both are launched as direct `node` processes
# (see CMD below and the worker command in docker-compose.yml) — never via
# npm — so the real process is the container's PID 1 (or tini's direct child
# with `init: true`) and SIGTERM reaches its graceful-shutdown handler
# instead of dying inside an npm/tsx wrapper. Worker needs the source tree +
# git CLI; the app needs the .next build + prod deps.
# Migrations run via a one-shot compose service (`npx prisma migrate deploy`),
# which needs prisma.config.ts + prisma/ in the image — both are copied below.

FROM node:24-bookworm-slim AS base
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1
WORKDIR /app

FROM base AS build-deps
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
# postinstall runs `prisma generate`, so the schema must exist before `npm ci`.
COPY prisma ./prisma
COPY prisma.config.ts ./prisma.config.ts
RUN npm ci --include=dev

FROM base AS builder
# Build-time-only dummy secrets so `next build` can evaluate routes that read
# env at import time. Declared only in this stage: they never reach the runner.
ARG DATABASE_URL=postgresql://build:build@localhost:5432/build
ARG BETTER_AUTH_SECRET=build-only-secret-12345678901234
ENV DATABASE_URL=$DATABASE_URL \
    BETTER_AUTH_SECRET=$BETTER_AUTH_SECRET
COPY --from=build-deps /app/node_modules ./node_modules
COPY . .
# src/generated is dockerignored (build artifact); copy the client generated
# by postinstall in the deps stage.
COPY --from=build-deps /app/src/generated ./src/generated
# public/ is not required by Next and may be absent from the context.
RUN mkdir -p /app/public && npm run build

FROM base AS runtime-deps
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY prisma ./prisma
COPY prisma.config.ts ./prisma.config.ts
# --build-from-source: the tree-sitter prebuilt .node binaries need
# GLIBCXX_3.4.31, but bookworm's libstdc++ tops out at 3.4.30, so a prebuild
# kept by the install-time load test would fail to dlopen in the worker.
# Forcing source builds (node-gyp-build honours npm_config_build_from_source)
# links the grammars against bookworm's libstdc++ instead.
RUN npm ci --omit=dev --build-from-source

FROM base AS runner
RUN apt-get update \
    && apt-get install -y --no-install-recommends git openssh-client ca-certificates libstdc++6 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --uid 1001 nextjs \
    && mkdir -p /app/data \
    && chown nextjs:nextjs /app/data

ENV HOSTNAME=0.0.0.0 \
    PORT=3000

COPY --from=runtime-deps --chown=nextjs:nextjs /app/node_modules ./node_modules
COPY --from=builder --chown=nextjs:nextjs /app/.next ./.next
COPY --from=builder --chown=nextjs:nextjs /app/public ./public
COPY --from=builder --chown=nextjs:nextjs /app/next.config.ts ./next.config.ts
COPY --from=builder --chown=nextjs:nextjs /app/package.json ./package.json
COPY --from=builder --chown=nextjs:nextjs /app/tsconfig.json ./tsconfig.json
COPY --from=builder --chown=nextjs:nextjs /app/src ./src
# The opt-in `mock` Compose profile runs the deterministic mock embedding
# server from this image (scripts/mock-embeddings.mjs); ship just that script.
COPY --from=builder --chown=nextjs:nextjs /app/scripts/mock-embeddings.mjs ./scripts/mock-embeddings.mjs
COPY --from=builder --chown=nextjs:nextjs /app/prisma ./prisma
COPY --from=builder --chown=nextjs:nextjs /app/prisma.config.ts ./prisma.config.ts
COPY --from=builder --chown=nextjs:nextjs /app/.env.example ./.env.example
# The image is itself a conveyed work (GHCR): ship the license text with it.
COPY --from=builder --chown=nextjs:nextjs /app/LICENSE ./LICENSE

USER nextjs

LABEL org.opencontainers.image.licenses="AGPL-3.0-only"

EXPOSE 3000

# Anonymous health: 200 = healthy, 503 = degraded (see GET /api/v1/health).
# The worker container overrides this with `healthcheck: disable: true` in
# docker-compose.yml.
HEALTHCHECK --interval=30s --timeout=10s --retries=3 --start-period=40s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/v1/health').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# Direct node invocation of Next's CLI (the same file node_modules/.bin/next
# points at): no npm/shell wrapper between PID 1 and the server, so
# `docker stop` signals reach Next's own graceful shutdown. Note: Next's
# handler closes the server then exits 143 (128+SIGTERM) by design — see
# "App container exit code on stop" in README.md. Do not set
# NEXT_MANUAL_SIG_HANDLE; that would remove the graceful close entirely.
CMD ["node", "node_modules/next/dist/bin/next", "start"]
