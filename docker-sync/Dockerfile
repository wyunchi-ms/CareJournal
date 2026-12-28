# syntax=docker/dockerfile:1.7

ARG NODE_IMAGE=node:24-alpine

# ── Stage 1: Build CareJournal browser SPA (optional via INCLUDE_WEB_APP) ─────
FROM ${NODE_IMAGE} AS web-builder
ARG INCLUDE_WEB_APP=true
ARG INCLUDE_OHIF=true
WORKDIR /web

COPY package.json package-lock.json ./
RUN if [ "$INCLUDE_WEB_APP" = "true" ]; then \
      if [ "$INCLUDE_OHIF" = "true" ]; then apk add --no-cache python3; fi && \
      npm ci; \
    fi

COPY index.html tsconfig.json tsconfig.app.json tsconfig.node.json vite.config.ts ./
COPY public ./public
COPY scripts ./scripts
COPY src ./src

RUN mkdir -p dist-browser && \
    if [ "$INCLUDE_WEB_APP" = "true" ]; then \
      if [ "$INCLUDE_OHIF" = "true" ]; then \
        npm run build:browser; \
      else \
        npx tsc -b && node scripts/build-browser.mjs; \
      fi; \
    fi

# ── Stage 2: Compile standalone Node 24 TypeScript sync server ────────────────
FROM ${NODE_IMAGE} AS server-builder
WORKDIR /srv

COPY docker-sync/package.json docker-sync/tsconfig.json ./
RUN npm install --no-audit --no-fund
COPY docker-sync/src ./src
RUN npm run build

# ── Stage 3: Minimal production runtime (zero runtime node_modules!) ──────────
FROM ${NODE_IMAGE} AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    DATA_DIR=/data \
    WEB_DIR=/app/web \
    BROWSER_DIR=/app/browser

RUN mkdir -p /data /app/browser && chown -R node:node /data /app

COPY --chown=node:node docker-sync/package.json ./package.json
COPY --chown=node:node --from=server-builder /srv/dist ./dist
COPY --chown=node:node docker-sync/web ./web
COPY --chown=node:node --from=web-builder /web/dist-browser ./browser

USER node

EXPOSE 8787
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/api/v1/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/index.js"]
