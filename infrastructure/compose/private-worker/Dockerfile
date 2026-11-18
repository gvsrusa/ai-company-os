# Private outbound-only worker (RUN-012, ADR-0035, ADR-0046). Build context: the repository root.
#   docker compose -f infrastructure/compose/dev.yml --profile private-pool up private-worker
# It needs only outbound HTTPS access to the control plane (pool token); it has no Temporal
# connection, no database credentials and no envelope key (the entry point refuses either).
FROM node:24.21.0-trixie-slim@sha256:173f125896c3b47ddf056734c7ea789d04595a6a08769a8f78e0df642781fb66
WORKDIR /app
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile --filter "@aicos/worker..." \
 && pnpm --filter "@aicos/worker..." run build
USER node
ENV NODE_ENV=production
CMD ["node", "apps/worker/dist/private-main.js"]
