# Local setup and verification

Verified on macOS 27 (arm64), Docker Desktop 29.4, Node 24.21, pnpm 12.16 (2026-11-17).
Linux and Windows have **not** been verified yet; CI (ubuntu-24.04) is configured but has not run.

## Prerequisites

- Node 24 LTS (`.nvmrc`), `corepack enable` (pins pnpm from `package.json`)
- Docker with Compose v2; ports 55432 (Postgres), 8080 (Keycloak), 3000 (web), 4000/4001 (API) free

## First run

```bash
corepack enable
pnpm install --frozen-lockfile
cp .env.example .env            # DEV-ONLY values
pnpm infra:up                   # Postgres + Keycloak, waits until healthy
set -a; . ./.env; set +a; pnpm db:migrate
pnpm --filter './packages/*' build
pnpm dev                        # API :4000 (mgmt :4001), web :3000
```

The tenant secret store (`vault:` references, ADR-0047) is off by default. To switch it on
locally, uncomment `SECRET_STORE_MASTER_KEY_REF` and the DEV-ONLY `SECRET_STORE_MASTER_KEY_V1`
in `.env` (accepted only with `NODE_ENV=development` or `test`), or generate your own key with
`echo "SECRET_STORE_MASTER_KEY_V1=$(openssl rand -base64 32)" >> .env`, then restart the API and
worker.

Open http://localhost:3000 and sign in as `alice@alpha.test` / `dev-only-Password1!`
(also `bob@beta.test`, `carol@alpha.test`, `dave@alpha.test`). These accounts exist only in the
local Keycloak realm imported from `infrastructure/compose/keycloak/aicos-realm.json`.

## One-command verification

```bash
pnpm exec playwright install chromium   # once
pnpm verify
```

Runs format, lint and boundary rules, typecheck, unit tests, real-database migration/security/
integration/contract tests, production builds, browser acceptance with axe, persistence and
restore drills, dependency audit and secret scan. Any failure stops the run.

## Reset

`pnpm infra:down` stops containers. `docker compose -f infrastructure/compose/dev.yml down -v`
also **deletes** the local database and Keycloak state (realm is re-imported on next start).

## Troubleshooting

- `PostgreSQL unavailable` in tests: run `pnpm infra:up`.
- Login loops to Keycloak: check `OIDC_ISSUER` is exactly `http://localhost:8080/realms/aicos`
  in `.env` (issuer must match the token's `iss`).
- Keycloak unhealthy on first start: it imports the realm; allow ~30 s.
