# Private outbound-only worker (RUN-012, ADR-0035, ADR-0046). Build context: the repository root.
#   docker compose -f infrastructure/compose/dev.yml --profile private-pool up private-worker
# It needs only outbound HTTPS access to the control plane (pool token); it has no Temporal
# connection, no database credentials and no envelope key (the entry point refuses either).
FROM rust:1.99.1-bookworm@sha256:e6f2cff35d0f309acf8433b4f05878ed77092602c5065cc81801177da0bb3a9c AS rust
WORKDIR /src
COPY Cargo.toml Cargo.lock rust-toolchain.toml ./
COPY crates ./crates
RUN cargo build --release --locked -p aicos-sandbox -p aicos-node

FROM node:24.21.0-trixie-slim@sha256:173f125896c3b47ddf056734c7ea789d04595a6a08769a8f78e0df642781fb66
COPY --from=rust /src/target/release/aicos-sandbox /usr/local/bin/
COPY --from=rust /src/target/release/libaicos_node.so /usr/local/lib/aicos.node
ENV AICOS_NODE_BINDING=/usr/local/lib/aicos.node
ENV AICOS_SANDBOX_BIN=/usr/local/bin/aicos-sandbox
WORKDIR /app
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile --filter "@aicos/worker..." \
 && pnpm --filter "@aicos/worker..." run build
USER node
ENV NODE_ENV=production
CMD ["node", "apps/worker/dist/private-main.js"]
