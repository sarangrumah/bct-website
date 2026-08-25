# syntax=docker/dockerfile:1
# Multi-stage build — output standalone Next.js, non-root, image ramping.

FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM node:22-alpine AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# NODE_ENV disetel EKSPLISIT, bukan diserahkan ke default Next: next.config.ts menambahkan
# 'unsafe-eval' ke CSP saat NODE_ENV === "development", dan nilai itu DIBAKAR ke
# routes-manifest.json pada saat build. Tanpa baris ini, kebersihan header di dalam image
# hanya bergantung pada Next yang kebetulan mengisi fallback "production".
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1
RUN npm run build
# Guard dijalankan DI DALAM build image, bukan cuma di CI: image tidak akan pernah terbentuk
# (apalagi ter-push ke GHCR) dari artefak yang melanggar, terlepas dari workflow mana yang
# memanggil `docker build`.
RUN node scripts/check-csp.mjs && node scripts/check-pii.mjs

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0
# non-root (user "node" bawaan image)
COPY --from=build --chown=node:node /app/.next/standalone ./
COPY --from=build --chown=node:node /app/.next/static ./.next/static
COPY --from=build --chown=node:node /app/public ./public
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/ > /dev/null || exit 1
CMD ["node", "server.js"]
