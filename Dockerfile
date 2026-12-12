# syntax=docker/dockerfile:1
# One image: the Hono server serves the API and the Vite build.

FROM node:26-bookworm-slim AS base
WORKDIR /app

# ---- deps (dev included, needed for the build) ----
FROM base AS deps
COPY package.json package-lock.json ./
COPY client/package.json client/
COPY server/package.json server/
RUN npm ci

# ---- build client + server ----
FROM base AS builder
# npm workspaces hoists every dependency into the root node_modules.
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

# ---- production deps only ----
FROM base AS prod-deps
COPY package.json package-lock.json ./
COPY client/package.json client/
COPY server/package.json server/
RUN npm ci --omit=dev --workspace server

# ---- runner ----
FROM base AS runner
LABEL org.opencontainers.image.title="Parcelrr" \
      org.opencontainers.image.description="Your parcels, found in your mail and followed to your door" \
      org.opencontainers.image.source="https://github.com/nathan71370/parcelrr" \
      org.opencontainers.image.licenses="MIT"
ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/data \
    STATIC_DIR=/app/client/dist
RUN groupadd -r app && useradd -r -g app app \
    && mkdir -p /data && chown -R app:app /data

COPY --from=prod-deps --chown=app:app /app/node_modules ./node_modules
COPY --from=builder --chown=app:app /app/server/dist ./server/dist
COPY --from=builder --chown=app:app /app/server/package.json ./server/package.json
COPY --from=builder --chown=app:app /app/client/dist ./client/dist

USER app
EXPOSE 3000
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --start-interval=2s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server/dist/index.js"]
