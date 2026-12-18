# syntax=docker/dockerfile:1.7
# MAIster — single-image Node 24 + Python 3.12 + uv per the locked container target.
# Workspace: monorepo (pnpm) with `web/` (Next.js) and `supervisor/` (ACP daemon).
# Build stages: builder → development → production.

ARG NODE_VERSION=24.22.2-bookworm-slim@sha256:01d566e8d94d8c619591d78652babfccd3c6992a3dffa9ed5ab39e11cf6c70e9
ARG PNPM_VERSION=11.3.0
ARG UV_VERSION=0.11.16
ARG PYTHON_VERSION=3.12

# ---------- Common base: Node + git + curl + Python toolchain via uv ----------
FROM node:${NODE_VERSION} AS base
ARG PNPM_VERSION
ARG UV_VERSION
ARG PYTHON_VERSION

ENV PNPM_HOME=/usr/local/pnpm
ENV PATH=$PNPM_HOME:$PATH
ENV UV_PYTHON_INSTALL_DIR=/opt/uv-python
ENV UV_PYTHON_PREFERENCE=only-managed

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates \
      bubblewrap \
      curl \
      git \
      poppler-utils \
      procps \
      build-essential \
      tini \
 && rm -rf /var/lib/apt/lists/* \
 && corepack enable \
 && corepack prepare pnpm@${PNPM_VERSION} --activate \
 && curl -LsSf https://astral.sh/uv/${UV_VERSION}/install.sh | env UV_INSTALL_DIR=/usr/local/bin sh \
 && UV_PYTHON_BIN_DIR=/usr/local/bin uv python install ${PYTHON_VERSION} \
 && ln -s "$(uv python find "${PYTHON_VERSION}")" /usr/local/bin/python3 \
 && ln -s python3 /usr/local/bin/python

WORKDIR /app

# ---------- builder: full monorepo deps + web production build ----------
FROM base AS builder
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches/ ./patches/
COPY web/package.json ./web/
COPY supervisor/package.json ./supervisor/
COPY mcp/package.json ./mcp/
COPY stand-connector/package.json ./stand-connector/
COPY site/package.json ./site/
COPY site-docs/package.json ./site-docs/
COPY scripts/check-native-dependencies.mjs ./scripts/
# Public site/docs have separate images; retain the root validation tooling.
RUN --mount=type=cache,target=/usr/local/pnpm/store \
    pnpm --filter maister --filter maister-web... --filter @maister/supervisor... --filter @maister/mcp... install --frozen-lockfile \
 && node scripts/check-native-dependencies.mjs
COPY web/ ./web/
COPY supervisor/ ./supervisor/
# The MCP facade is part of the runtime image.
COPY mcp/ ./mcp/
COPY runtime/ ./runtime/
COPY scripts/ ./scripts/
ARG MAISTER_BUILD_MAX_WORKERS
ARG MAISTER_BUILD_PROFILE=default
ARG TURBO_TASKS_AVAILABLE_PARALLELISM
RUN NODE_OPTIONS=--max-old-space-size=4096 pnpm --filter maister-web build \
 && test -r /app/mcp/dist/main.js

# ---------- development: hot reload via pnpm dev / supervisor dev ----------
FROM base AS development
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches/ ./patches/
COPY web/package.json ./web/
COPY supervisor/package.json ./supervisor/
COPY mcp/package.json ./mcp/
COPY stand-connector/package.json ./stand-connector/
COPY site/package.json ./site/
COPY site-docs/package.json ./site-docs/
COPY scripts/check-native-dependencies.mjs ./scripts/
RUN --mount=type=cache,target=/usr/local/pnpm/store \
    pnpm --filter maister --filter maister-web... --filter @maister/supervisor... --filter @maister/mcp... install --frozen-lockfile \
 && node scripts/check-native-dependencies.mjs
ENV NODE_ENV=development
ENV NEXT_TELEMETRY_DISABLED=1
WORKDIR /app
EXPOSE 3000 7777 9229
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["pnpm", "--filter", "maister-web", "dev"]

FROM base AS confined-reader
COPY deploy/maister-confined-read.c /tmp/
RUN cc -std=c11 -Wall -Wextra -Werror -O2 -static /tmp/maister-confined-read.c -o /maister-confined-read

# ---------- production: minimal runtime, non-root ----------
FROM base AS production
ARG PYTHON_VERSION
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

RUN groupadd --system --gid 1001 app \
 && useradd  --uid 1001 --gid app --home /app --shell /usr/sbin/nologin app \
 && mkdir -p /app/.maister/home \
 && chown -R app:app /app

COPY --from=builder --chown=app:app /app /app
COPY --from=confined-reader --chmod=0555 /maister-confined-read /usr/local/bin/maister-confined-read
ENV MAISTER_CONFINED_READ_BIN=/usr/local/bin/maister-confined-read

USER app
WORKDIR /app/web
EXPOSE 3000 7777
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "--import", "tsx", "server.ts"]
