#!/usr/bin/env bash
# Linux verification (Completion Phase 2, Task 7): runs the REAL unit, DB-backed (migration,
# security, integration, contract) suites in a node:24 container, and the Playwright e2e suite in
# the official Playwright image, both attached to the Compose network with a fresh
# `pnpm install --frozen-lockfile` on a container-only copy of the tracked tree (host darwin
# node_modules are never mounted).
#
# Usage: scripts/verify-linux.sh [--platform linux/arm64|linux/amd64] [--suites unit,db,e2e]
# Requires: Docker, the stack up (`pnpm infra:up`). Host Docker Desktop runs amd64 via emulation.
# Copies the committed HEAD (git archive); uncommitted changes are NOT tested (warned about).
set -euo pipefail
cd "$(dirname "$0")/.."

NODE_IMAGE='node:24.21.0-trixie@sha256:1278a37eb510ec1606fba0e80f554bcc941ae0b44f35ae373c4822ae7717c64d'
PW_IMAGE='mcr.microsoft.com/playwright:v1.64.1-noble@sha256:2f05f8a734509a7b3f26a912639488ee08f58a7b292d14d62271bcff9038768f'
NETWORK="${COMPOSE_NETWORK:-aicos_default}"
PLATFORM=linux/arm64
SUITES=unit,db,e2e
while [ $# -gt 0 ]; do
  case "$1" in
    --platform) PLATFORM="$2"; shift 2 ;;
    --suites) SUITES="$2"; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
# Playwright image tag must match the repo's @playwright/test version.
PW_VER=$(node -p "require('./package.json').devDependencies['@playwright/test']")
case "$PW_IMAGE" in *"v$PW_VER-"*) ;; *) echo "PW_IMAGE does not match @playwright/test $PW_VER" >&2; exit 1 ;; esac
[ -z "$(git status --porcelain)" ] || echo 'warning: uncommitted changes are not copied (HEAD only)' >&2
docker network inspect "$NETWORK" >/dev/null 2>&1 || { echo "network $NETWORK missing: run pnpm infra:up" >&2; exit 1; }

NAME="aicos-linux-verify-$$"
trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true' EXIT
step() { printf '\n\033[1m==> [%s] %s\033[0m\n' "$PLATFORM" "$*"; }
has() { case ",$SUITES," in *",$1,"*) return 0 ;; *) return 1 ;; esac; }

start() { # $1 = image
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker run -d --name "$NAME" --platform "$PLATFORM" --network "$NETWORK" \
    -e CI=1 -e COREPACK_ENABLE_DOWNLOAD_PROMPT=0 --init "$1" sleep infinity >/dev/null
  git archive HEAD | docker exec -i "$NAME" sh -c 'mkdir -p /work && tar -x -C /work'
  docker exec "$NAME" uname -m
  docker exec -d -w /work "$NAME" node scripts/linux-forward.mjs
  docker exec "$NAME" sh -c 'corepack enable && cd /work && cp .env.example .env &&
    echo "SERVICE_TOKEN_SIGNING_KEY=\"$(openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 | awk "NF{printf \"%s\\\\n\",\$0}")\"" >> .env'
}
run() { docker exec -w /work "$NAME" bash -c "set -euo pipefail; set -a; . ./.env; set +a; $*"; }

if has unit || has db; then
  step "Container node: $NODE_IMAGE"
  start "$NODE_IMAGE"
  run 'node -v; pnpm -v; uname -a'
  step 'pnpm install --frozen-lockfile (fresh, in container)'
  run 'pnpm install --frozen-lockfile'
  step 'Build packages'
  run "pnpm --filter './packages/*' build"
  has unit && { step 'Unit tests'; run 'pnpm test:unit'; }
  has db && { step 'DB-backed tests (migrations, security, integration, contracts)'; run 'pnpm test:db'; }
fi

if has e2e; then
  step "Container playwright: $PW_IMAGE"
  start "$PW_IMAGE"
  run 'node -v; npm i -g corepack >/dev/null 2>&1 || true; corepack enable; pnpm -v'
  step 'pnpm install --frozen-lockfile (fresh, in container)'
  run 'pnpm install --frozen-lockfile'
  step 'Migrate + production builds'
  run 'pnpm db:migrate && pnpm build'
  step 'Playwright e2e'
  run 'pnpm test:e2e'
fi
printf '\n\033[1;32mverify-linux [%s] [%s]: passed\033[0m\n' "$PLATFORM" "$SUITES"
