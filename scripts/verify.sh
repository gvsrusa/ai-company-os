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
pnpm audit --audit-level=high

step 'Secret scan (git history)'
docker run --rm -v "$PWD:/repo:ro" "$GITLEAKS_IMAGE" git /repo --config /repo/.gitleaks.toml --redact --no-banner

printf '\n\033[1;32mverify: all checks passed\033[0m\n'
