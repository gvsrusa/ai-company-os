#!/usr/bin/env bash
# Linux verification (Completion Phase 2, Task 7): runs the REAL unit, DB-backed (migration,
# security, integration, contract) suites in a node:24 container, and the Playwright e2e suite in
# the official Playwright image, both attached to the Compose network with a fresh
# `pnpm install --frozen-lockfile` on a container-only copy of the tracked tree (host darwin
# node_modules are never mounted).
#
# Usage: scripts/verify-linux.sh [--platform linux/arm64|linux/amd64] [--suites unit,db,e2e] [--isolated-stack]
# Requires: Docker and either --isolated-stack or the stack up (`pnpm infra:up`). Host Docker Desktop runs amd64 via emulation.
# The container gets the host Docker socket (see SECURITY note below). Copies the committed HEAD (git archive); uncommitted changes are NOT tested (warned about).
set -euo pipefail
cd "$(dirname "$0")/.."

NODE_IMAGE='node:24.21.0-trixie@sha256:1278a37eb510ec1606fba0e80f554bcc941ae0b44f35ae373c4822ae7717c64d'
RUST_IMAGE='rust:1.99.1-bookworm@sha256:e6f2cff35d0f309acf8433b4f05878ed77092602c5065cc81801177da0bb3a9c'
PW_IMAGE='mcr.microsoft.com/playwright:v1.64.1-noble@sha256:2f05f8a734509a7b3f26a912639488ee08f58a7b292d14d62271bcff9038768f'
# docker:cli supplies the (static) Docker CLI the sandbox/private-pool tests spawn.
DOCKER_CLI_IMAGE='docker:29-cli@sha256:34507eb5069d8be82c95dd3b6987d4250fd5fee49b82e2509b7d7a7030740d6d'
# SECURITY: the container gets the HOST Docker socket (control of the host daemon). Acceptable for
# this local verification script only; never run it with untrusted code or in a shared environment.
# The sandbox bind-mounts workspace dirs under tmpdir() into sibling containers, and the daemon
# resolves those paths on the HOST, so TMPDIR is a directory mounted at the identical path.
SHARED_TMP="$(mkdir -p "${AICOS_VERIFY_TMP:-/tmp/aicos-linux-verify}" && cd "${AICOS_VERIFY_TMP:-/tmp/aicos-linux-verify}" && pwd -P)"
NETWORK="${COMPOSE_NETWORK:-aicos_default}"
PLATFORM=linux/arm64
SUITES=unit,db,e2e
ISOLATED=false
while [ $# -gt 0 ]; do
  case "$1" in
    --isolated-stack) ISOLATED=true; shift ;;
    --platform) PLATFORM="$2"; shift 2 ;;
    --suites) SUITES="$2"; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
# Playwright image tag must match the repo's @playwright/test version.
PW_VER=$(node -p "require('./package.json').devDependencies['@playwright/test']")
case "$PW_IMAGE" in *"v$PW_VER-"*) ;; *) echo "PW_IMAGE does not match @playwright/test $PW_VER" >&2; exit 1 ;; esac
[ -z "$(git status --porcelain)" ] || echo 'warning: uncommitted changes are not copied (HEAD only)' >&2
REVISION=$(git rev-parse --verify HEAD)
echo "Verifying commit $REVISION"
NAME="aicos-linux-verify-$$"
BUILDER="$NAME-rust"
STACK_TMP=
STACK_DIR=
STACK_PROJECT=
isolated_compose() {
  env -u POSTGRES_SUPERUSER_PASSWORD -u AICOS_OWNER_PASSWORD -u AICOS_RUNTIME_PASSWORD -u AICOS_WORKER_PASSWORD -u KEYCLOAK_ADMIN_PASSWORD \
    docker compose --env-file /dev/null -p "$STACK_PROJECT" -f "$STACK_DIR/dev.yml" -f "$STACK_DIR/private.yml" "$@"
}
cleanup() {
  docker rm -f "$NAME" "$BUILDER" >/dev/null 2>&1 || true
  if [ -n "$STACK_PROJECT" ]; then
    isolated_compose down --volumes
  fi
  if [ -n "$STACK_TMP" ]; then rm -rf -- "$STACK_TMP"; fi
}
trap cleanup EXIT
if "$ISOLATED"; then
  # Pin the stack definitions and fixtures to the same revision as both application containers.
  STACK_TMP=$(mktemp -d "$SHARED_TMP/stack.XXXXXXXX")
  git archive "$REVISION" infrastructure/compose | tar -x -C "$STACK_TMP"
  STACK_DIR="$STACK_TMP/infrastructure/compose"
  # No published ports. Each run gets its own databases, realm, queues, volumes and network.
  cat > "$STACK_DIR/private.yml" <<'YAML'
services:
  postgres:
    ports: !reset []
  keycloak:
    ports: !reset []
  temporal:
    ports: !reset []
YAML
  STACK_PROJECT="aicos-verify-$(basename "$STACK_TMP" | tr '[:upper:].' '[:lower:]-')"
  NETWORK="${STACK_PROJECT}_default"
else
  docker network inspect "$NETWORK" >/dev/null 2>&1 || { echo "network $NETWORK missing: run pnpm infra:up or use --isolated-stack" >&2; exit 1; }
fi
# Each run retains its own private reports after the temporary containers are removed.
REPORT_DIR=$(mktemp -d "$SHARED_TMP/results.XXXXXXXX")
printf 'Verification reports: %s\n' "$REPORT_DIR"
printf '%s\n' "$REVISION" > "$REPORT_DIR/commit"
FAILED_SUITES=()
step() { printf '\n\033[1m==> [%s] %s\033[0m\n' "$PLATFORM" "$*"; }
has() { case ",$SUITES," in *",$1,"*) return 0 ;; *) return 1 ;; esac; }

start() { # $1 = image
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker run -d --name "$NAME" --cpus "${AICOS_VERIFY_CPUS:-3}" --platform "$PLATFORM" --network "$NETWORK" \
    -e CI=1 -e COREPACK_ENABLE_DOWNLOAD_PROMPT=0 -e "TMPDIR=$SHARED_TMP" \
    -e AICOS_MIGRATOR_BIN=/usr/local/bin/aicos-migrate \
    -e AICOS_WORKFLOW_WORKER_BIN=/usr/local/bin/aicos-workflow-worker \
    -e AICOS_PRIVATE_WORKER_BIN=/usr/local/bin/aicos-private-worker \
    -e AICOS_RELAY_BIN=/usr/local/bin/aicos-outbox-relay \
    -e AICOS_PLAN_RECONCILER_BIN=/usr/local/bin/aicos-reconcile-plans \
    -e AICOS_WORKFLOW_REPLAY_BIN=/usr/local/bin/aicos-workflow-replay \
    -e AICOS_API_BIN=/usr/local/bin/aicos-api \
    -e AICOS_NODE_BINDING=/usr/local/lib/libaicos_node.so \
    -e AICOS_SANDBOX_BIN=/usr/local/bin/aicos-sandbox \
    -e AICOS_ROTATE_BIN=/usr/local/bin/aicos-rotate-secrets \
    -v /var/run/docker.sock:/var/run/docker.sock -v "$SHARED_TMP:$SHARED_TMP" \
    --init "$1" sleep infinity >/dev/null
  # Pinned Docker CLI for this platform, copied out of the docker:cli image.
  local cli; cli=$(docker create --platform "$PLATFORM" "$DOCKER_CLI_IMAGE")
  docker cp "$cli:/usr/local/bin/docker" - | docker cp - "$NAME:/usr/local/bin/"
  docker rm "$cli" >/dev/null
  docker exec "$NAME" docker version --format '{{.Client.Version}} / server {{.Server.Version}}'
  git archive "$REVISION" | docker exec -i "$NAME" sh -c 'mkdir -p /work && tar -x -C /work'
  docker cp "$BUILDER:/work/target/release/aicos-migrate" - | docker cp - "$NAME:/usr/local/bin/"
  docker cp "$BUILDER:/work/target/release/aicos-workflow-worker" - | docker cp - "$NAME:/usr/local/bin/"
  docker cp "$BUILDER:/work/target/release/aicos-private-worker" - | docker cp - "$NAME:/usr/local/bin/"
  docker cp "$BUILDER:/work/target/release/aicos-outbox-relay" - | docker cp - "$NAME:/usr/local/bin/"
  docker cp "$BUILDER:/work/target/release/aicos-reconcile-plans" - | docker cp - "$NAME:/usr/local/bin/"
  docker cp "$BUILDER:/work/target/release/aicos-workflow-replay" - | docker cp - "$NAME:/usr/local/bin/"
  docker cp "$BUILDER:/work/target/release/aicos-api" - | docker cp - "$NAME:/usr/local/bin/"
  docker cp "$BUILDER:/work/target/release/libaicos_node.so" - | docker cp - "$NAME:/usr/local/lib/"
  docker cp "$BUILDER:/work/target/release/aicos-sandbox" - | docker cp - "$NAME:/usr/local/bin/"
  docker cp "$BUILDER:/work/target/release/aicos-rotate-secrets" - | docker cp - "$NAME:/usr/local/bin/"
  docker exec "$NAME" uname -m
  docker exec -d -w /work "$NAME" node scripts/linux-forward.mjs
  for _ in $(seq 50); do # wait until all three forwarders listen
    docker exec "$NAME" node -e "Promise.all([55432,8080,7233].map(p=>new Promise((r,j)=>require('net').connect(p,'127.0.0.1').on('connect',function(){this.destroy();r()}).on('error',j)))).then(()=>process.exit(0),()=>process.exit(1))" && break
    sleep 0.2
  done
  docker exec "$NAME" sh -c 'cd /work && cp .env.example .env &&
    echo "SERVICE_TOKEN_SIGNING_KEY=\"$(openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 | awk "NF{printf \"%s\\\\n\",\$0}")\"" >> .env'
}
run() { docker exec -w /work "$NAME" bash -c "set -euo pipefail; set -a; . ./.env; set +a; $*"; }

# The db suite must skip only for the known environment guards (live GitHub, Ollama). Sandbox and
# private-pool Docker tests must run here: report any skipped Docker-gated test as a failure.
skipcheck() {
  run "node -e \"const r=require('$REPORT_DIR/db.json');const sk=r.testResults.flatMap(f=>f.assertionResults.filter(t=>t.status==='skipped').map(t=>f.name.replace('/work/','')+' :: '+t.fullName));require('fs').writeFileSync('$REPORT_DIR/skipped.txt',sk.sort().join('\n')+'\n');const d=sk.filter(x=>/^tests\\/security\\/sandbox\\.test\\.ts|:: coding run on a pool/.test(x));console.log('skipped:',sk.length,'docker-gated skipped:',d.length);process.exit(d.length?1:0)\""
}

step 'Build and test the Rust backend for the target platform'
# Leave memory for the development services sharing Docker Desktop during native compilation.
docker run -d --name "$BUILDER" --platform "$PLATFORM" -e "CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS:-2}" "$RUST_IMAGE" sleep infinity >/dev/null
git archive "$REVISION" | docker exec -i "$BUILDER" sh -c 'mkdir -p /work && tar -x -C /work'
docker exec -w /work "$BUILDER" cargo test --locked --workspace
docker exec -w /work "$BUILDER" cargo build --release --locked --workspace

if "$ISOLATED"; then isolated_compose up -d --wait postgres keycloak temporal; fi

if has unit || has db; then
  step "Container node: $NODE_IMAGE"
  start "$NODE_IMAGE"
  run 'corepack enable; node -v; pnpm -v; uname -a'
  step 'pnpm install --frozen-lockfile (fresh, in container)'
  run 'pnpm install --frozen-lockfile'
  step 'Build packages'
  run "pnpm --filter './packages/*' build"
  # The design-prototype renderer tests drive Chromium (the host prerequisite, as in CI).
  has db && { step 'Playwright Chromium + OS dependencies (renderer tests)'; run 'pnpm exec playwright install --with-deps chromium'; }
  if has unit; then
    step 'Unit tests'
    run 'pnpm test:unit' || FAILED_SUITES+=(unit)
  fi
  if has db; then
    step 'DB-backed tests (migrations, security, integration, contracts)'
    run "umask 077; pnpm exec vitest run --project db --reporter=default --reporter=json --outputFile='$REPORT_DIR/db.json'" || FAILED_SUITES+=(db)
    step 'Skip check'
    skipcheck || FAILED_SUITES+=(skip-check)
  fi
fi

if has e2e; then
  step "Container playwright: $PW_IMAGE"
  start "$PW_IMAGE"
  # The Playwright image ships Node but not corepack: install the pinned pnpm directly.
  run "node -v; npm i -g pnpm@$(node -p "require('./package.json').packageManager.split('@')[1]") >/dev/null; pnpm -v" 
  step 'pnpm install --frozen-lockfile (fresh, in container)'
  run 'pnpm install --frozen-lockfile'
  step 'Migrate + production builds'
  # Compile one workspace package at a time so TypeScript and Next.js do not exhaust
  # the Docker VM while the identity, database and workflow services are running.
  run 'aicos-migrate && pnpm build --concurrency=1'
  step 'Playwright e2e'
  run 'pnpm test:e2e' || FAILED_SUITES+=(e2e)
fi
if [ "${#FAILED_SUITES[@]}" -gt 0 ]; then
  printf 'verify-linux [%s] failed suites: %s\n' "$PLATFORM" "${FAILED_SUITES[*]}" >&2
  exit 1
fi
printf '\n\033[1;32mverify-linux [%s] [%s]: passed\033[0m\n' "$PLATFORM" "$SUITES"
