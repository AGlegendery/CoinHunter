# Multi-stage build. The runtime image never contains dev tooling or .env.
FROM node:22-bookworm-slim AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json vitest.config.ts ./
COPY scripts ./scripts
COPY src ./src
RUN npm run build

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=builder /app/package.json /app/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=builder /app/dist ./dist
COPY config ./config
RUN mkdir -p data && chown -R node:node /app/data
USER node
# No HTTP server: health is the offline `doctor` CLI. No exposed ports.
HEALTHCHECK --interval=60s --timeout=15s --start-period=30s --retries=3 \
  CMD ["node", "dist/index.js", "doctor"]
CMD ["node", "dist/index.js", "help"]
