#!/usr/bin/env bash
# One-command verification (NFR-007, M1-18). CI runs exactly these steps.
# Requires: Node 24, pnpm (corepack), Docker. Fails on the first error; never retries silently.
set -euo pipefail
cd "$(dirname "$0")/.."

step() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
GITLEAKS_IMAGE='zricethezav/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f'

step 'Install (frozen lockfile)'
pnpm install --frozen-lockfile

step 'Format, lint, package boundaries'
pnpm format:check
pnpm lint

step 'Build packages and typecheck all workspaces'
cargo build --locked --workspace
export AICOS_MIGRATOR_BIN="$PWD/target/debug/aicos-migrate"
export AICOS_WORKFLOW_WORKER_BIN="$PWD/target/debug/aicos-workflow-worker"
export AICOS_PRIVATE_WORKER_BIN="$PWD/target/debug/aicos-private-worker"
export AICOS_RELAY_BIN="$PWD/target/debug/aicos-outbox-relay"
export AICOS_PLAN_RECONCILER_BIN="$PWD/target/debug/aicos-reconcile-plans"
export AICOS_WORKFLOW_REPLAY_BIN="$PWD/target/debug/aicos-workflow-replay"
export AICOS_API_BIN="$PWD/target/debug/aicos-api"
export AICOS_SANDBOX_BIN="$PWD/target/debug/aicos-sandbox"
export AICOS_ROTATE_BIN="$PWD/target/debug/aicos-rotate-secrets"
cargo test --locked --workspace
pnpm typecheck

step 'Unit tests'
pnpm test:unit

step 'Local stack (PostgreSQL + Keycloak)'
pnpm infra:up

step 'Migration, security, integration and contract tests (real PostgreSQL + Keycloak)'
pnpm test:db

step 'Apply migrations to the development database'
set -a; [ -f .env ] && . ./.env || . ./.env.example; set +a
pnpm db:migrate

step 'Production builds (API + web)'
pnpm build

step 'Browser acceptance + accessibility (Playwright)'
pnpm test:e2e

step 'Operational checks: persistence across restart, database failure drill, backup/restore'
bash tests/ops/persistence.sh
bash tests/ops/failure-drill.sh
bash scripts/restore-test.sh

step 'Dependency audit (fails on high/critical)'
# Shipped dependencies: strict, no exceptions.
pnpm audit --prod --audit-level=high
# All dependencies, including dev tooling. Each exception is a specific advisory with no patched
# release that is reachable only through dev tooling; re-check and remove when a fix ships.
#   GHSA-fc5q-39xc-vjpf (picomatch <=4.0.7 ReDoS, no patched version as of 2026-11-18) via
#   eslint / typescript-eslint glob dependencies only.
pnpm audit --audit-level=high --ignore GHSA-fc5q-39xc-vjpf

step 'Secret scan (git history)'
# Scan a packed mirror: Docker Desktop bind mounts can refuse loose git objects, and gitleaks
# then reports "no leaks" for a partial scan. Any gitleaks error fails the gate.
GL_TMP=$(mktemp -d)
git clone -q --no-local --mirror "$PWD" "$GL_TMP/repo.git"
gl_out=$(docker run --rm -v "$GL_TMP/repo.git:/repo:ro" -v "$PWD/.gitleaks.toml:/cfg.toml:ro" "$GITLEAKS_IMAGE" git /repo --config /cfg.toml --redact --no-banner 2>&1) || { echo "$gl_out"; rm -rf "$GL_TMP"; exit 1; }
rm -rf "$GL_TMP"
echo "$gl_out"
if echo "$gl_out" | grep -q 'ERR'; then echo 'secret scan reported errors (incomplete scan)'; exit 1; fi

printf '\n\033[1;32mverify: all checks passed\033[0m\n'
