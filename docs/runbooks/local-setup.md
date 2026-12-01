# Local setup and verification

Verified on macOS 27 (arm64), Docker Desktop 29.4, Node 24.21, pnpm 12.16 (2026-11-17).
Linux was verified in containers on this Mac (see [Linux verification](#linux-verification)); Windows is **unverified**; CI (ubuntu-24.04) is configured but has not run.

## Prerequisites

- Rust from `rust-toolchain.toml` (rustup selects the pinned version). Linux builds also need a C linker, pkg-config and OpenSSL development headers.
- Node 24 LTS (`.nvmrc`), `corepack enable` (pins pnpm from `package.json`)
- Docker with Compose v2 and available ports 55432 (PostgreSQL), 8080 (Keycloak), 7233 (Temporal), 3000 (web), 4000/4001 (API) and 4002 (worker health)

See the [Rust migration runbook](rust-backend.md) for Rust API and worker startup, background jobs and migration verification. The API uses PostgreSQL standard TLS negotiation for its application database connection.

## First run

```bash
corepack enable
pnpm install --frozen-lockfile
cp .env.example .env            # DEV-ONLY values
pnpm infra:up                   # PostgreSQL, Keycloak and Temporal; waits until healthy
set -a; . ./.env; set +a; pnpm db:migrate
pnpm --filter './packages/*' build
pnpm dev                        # Rust API :4000 (mgmt :4001), web :3000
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

### Run the coding journey against local Git

With the test database migrated, the workspace built, Docker running and the Playwright service
ports free, run `pnpm test:e2e:coding-local`. The command needs Git, OpenSSL and a running Ollama
with `qwen3:30b-a3b` installed. Set `AICOS_E2E_CODER_MODEL` to select another installed coding
model. Set `AICOS_E2E_ENV_FILE` to use a dedicated test stack.

Chromium follows the same M4 journey as the opt-in GitHub test. A local HTTPS fixture supplies
the account and pull request records, serves archives from a temporary Git repository, and
stores actual commits and branches there. CI check and workflow lists are empty. The worker
uses its real Docker sandbox and records the model's actual test output. The command requires
a pull request, verifies that the browser refreshed its published head, checks its Git ancestry
and prints its local commit SHA.

## Linux verification

`scripts/verify-linux.sh [--platform linux/arm64|linux/amd64] [--suites unit,db,e2e]` runs the real
suites on Linux with the stack from `pnpm infra:up` (Docker; amd64 runs under Docker Desktop
emulation). It copies the committed `HEAD` into a container-only filesystem (host darwin
`node_modules` are never mounted), runs a fresh `pnpm install --frozen-lockfile`, and attaches the
container to the Compose network (`aicos_default`). `scripts/linux-forward.mjs` forwards
`127.0.0.1:55432/8080/7233` to `postgres`/`keycloak`/`temporal` (the script waits until they
listen), so the suites, the OIDC issuer (`http://localhost:8080/realms/aicos`) and the browser run
unmodified. The suites run against the shared dev database and Keycloak: do not run a host
`pnpm test:db` at the same time. Run each platform separately; nothing aggregates them.

**Security note:** the container is given the host Docker socket (`/var/run/docker.sock`) plus a
pinned Docker CLI (`docker:29-cli@sha256:34507eb5…0d6d`), because the execution-sandbox (SEC-004)
and private-pool coding tests spawn sibling containers. That gives code in the container control
of the host Docker daemon: acceptable for this local verification script only, never for shared or
untrusted environments. The sandbox bind-mounts workspaces under `tmpdir()`, which the daemon
resolves on the host, so the script sets `TMPDIR` to a host directory mounted at the identical path
(`/tmp/aicos-linux-verify`, override with `AICOS_VERIFY_TMP`; the sandbox tests leave small temp
directories there). After the db suite the script fails if any Docker-gated test was skipped, and
writes the per-test skip list to that directory.

- unit, db: `node:24.21.0-trixie@sha256:1278a37e…c64d`; the db suite also installs Playwright
  Chromium (the design-prototype renderer tests need it, as on the host).
- e2e: `mcr.microsoft.com/playwright:v1.64.1-noble@sha256:2f05f8a7…8768f` (tag checked against the
  repo's `@playwright/test` 1.64.1 by the script); pnpm pinned from `packageManager`.

Results (2026-11-18, host macOS 27 arm64, Docker Desktop 29.4, Node 24, shared dev stack):

| Suite                                             | linux/arm64 (native)                                      | linux/amd64 (emulated)                          |
| ------------------------------------------------- | --------------------------------------------------------- | ----------------------------------------------- |
| unit (`pnpm test:unit`)                           | 918/918 passed, 47 files                                  | 918/918 passed, 47 files                        |
| db (migrations, security, integration, contracts) | 737 passed, 16 skipped, 0 failed; 70 files; about 3.5 min | 737 passed, 16 skipped, 0 failed; about 6.3 min |
| e2e Playwright (chromium)                         | 10 passed, 2 skipped, 0 failed; 34 s                      | 10 passed, 2 skipped, 0 failed; 2.2 min         |

The db row is from the re-run with the Docker socket (SEC-004 sandbox suite: 8 tests, and the
private-pool coding run: 1 test, now execute on Linux). The first db run had no Docker in the
container and reported 728 passed / 25 skipped: those 9 Docker-gated tests were **not** run on Linux
in that run. The unit and e2e rows are from the first runs (unaffected).

Skip lists were compared per test (vitest JSON, sorted, `diff`): the 16 skipped db tests on
macOS host, linux/arm64 and linux/amd64 are **identical**. They are environment guards: live GitHub
tests without `GITHUB_TOKEN`/`AICOS_DEMO_REPO` (`github.live`, `trackers.live`, `releases.live`,
`coding-loop.live`), tests that need Ollama (`runtime-recovery`, `routing.api`, `private-pool`
live inference). The 2 skipped e2e journeys (M3, M4) need a real model; the e2e skip list is
not compared against the host's.

Not covered by `verify-linux.sh`, and therefore **not** verified on Linux: `pnpm lint`,
`format:check`, `typecheck`, the ops drills (`tests/ops/*.sh`, `scripts/restore-test.sh`), the
dependency audit and the secret scan (these ran on the macOS host through `pnpm verify`). Windows
is **unverified**: no Windows host was available.

The first Linux run found a real portability bug: tool-call argument validation in
`apps/worker/src/pool-contract.ts` serialized a pathologically deep object with `JSON.stringify`
after the depth check had already failed, which overflowed the stack on linux/arm64 and escaped
validation. Fixed (the depth check now aborts validation) with a regression test.

## Reset

`pnpm infra:down` stops containers. `docker compose -f infrastructure/compose/dev.yml down -v`
also **deletes** the local database and Keycloak state (realm is re-imported on next start).

## Troubleshooting

- `PostgreSQL unavailable` in tests: run `pnpm infra:up`.
- Login loops to Keycloak: check `OIDC_ISSUER` is exactly `http://localhost:8080/realms/aicos`
  in `.env` (issuer must match the token's `iss`).
- Keycloak unhealthy on first start: it imports the realm; allow ~30 s.
