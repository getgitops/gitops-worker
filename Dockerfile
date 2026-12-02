# syntax=docker/dockerfile:1
# TODO: switch `bun install` to `bun install --frozen-lockfile` once bun.lock is committed
# (needs @getgitops/scanner published on npm, see README).

FROM node:22-alpine AS build
WORKDIR /app
RUN npm install -g bun@1
COPY package.json bun.lock* ./
RUN bun install
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN bun run build

FROM node:22-alpine AS deps
WORKDIR /app
RUN npm install -g bun@1
COPY package.json bun.lock* ./
RUN bun install --production

# Scanner binaries (pinned versions, SHA-256 verified by @getgitops/scanner) and the Trivy DB.
FROM node:22-alpine AS tools
RUN apk add --no-cache curl tar
WORKDIR /app
ENV GOPS_TOOLS_DIR=/opt/gops-tools TRIVY_CACHE_DIR=/opt/trivy-cache
COPY --from=deps /app/node_modules ./node_modules
RUN node -e "require('@getgitops/scanner').installAllTools()"
# Changes every day (the scheduled workflow passes today's date) so this layer is never served
# from cache and the vulnerability DB in the image is at most a day old.
ARG DB_DATE=unset
RUN echo "trivy db refresh: ${DB_DATE}" \
 && "$(find /opt/gops-tools/trivy -name trivy -type f | head -n 1)" image \
      --download-db-only --cache-dir /opt/trivy-cache --no-progress --quiet --skip-version-check

FROM node:22-alpine
# git: shallow clones. ca-certificates: HTTPS to GitHub and GitOps.
RUN apk add --no-cache git ca-certificates \
 && mkdir -p /var/lib/gitops-worker \
 && chown node:node /var/lib/gitops-worker
ENV NODE_ENV=production \
    PORT=3000 \
    WORKER_WORKDIR=/var/lib/gitops-worker \
    GOPS_TOOLS_DIR=/opt/gops-tools \
    TRIVY_CACHE_DIR=/opt/trivy-cache \
    TRIVY_NO_PROGRESS=true
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
# The Trivy cache stays writable: if the DB is older than a day Trivy refreshes it on its own.
COPY --from=tools --chown=node:node /opt/gops-tools /opt/gops-tools
COPY --from=tools --chown=node:node /opt/trivy-cache /opt/trivy-cache
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/healthz" || exit 1
CMD ["node", "dist/main.js"]
