# Build from the repository root. The private process authenticates to the control plane over
# HTTPS. It does not need a platform database, encryption key or Temporal connection.
FROM rust:1.99.1-bookworm@sha256:e6f2cff35d0f309acf8433b4f05878ed77092602c5065cc81801177da0bb3a9c AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock rust-toolchain.toml ./
COPY crates ./crates
COPY packages/domain/src/test-runner-specs.json ./packages/domain/src/test-runner-specs.json
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/target \
    cargo build --release --locked --bin aicos-private-worker \
    && install target/release/aicos-private-worker /usr/local/bin/aicos-private-worker

FROM docker:29.10.0-cli@sha256:34507eb5069d8be82c95dd3b6987d4250fd5fee49b82e2509b7d7a7030740d6d AS docker-cli
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
RUN apt-get update \
    && apt-get install --yes --no-install-recommends ca-certificates libssl3 tar gzip \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --uid 1000 --create-home --home-dir /home/node worker
COPY --from=build /usr/local/bin/aicos-private-worker /usr/local/bin/
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/
ENV HOME=/home/node NODE_ENV=production
USER worker
ENTRYPOINT ["/usr/local/bin/aicos-private-worker"]
