# AI Company OS

Company and application-lifecycle control plane for governed AI work
([PRD v0.3](docs/product/PRD.md), [SAD v0.2](docs/architecture/SAD.md)).

Proposed multi-agent features have a [research-backed roadmap](tasks/plan.md) and an [implementation queue](tasks/todo.md).

**Status: Milestone 1 (foundation), engineering-complete, awaiting design and security sign-off.**
See the [M1 report](docs/milestones/M1-report.md). There are no AI agents, model calls or
agent activity in this milestone, and the UI does not pretend otherwise.

## What works today (M1)

- Real OIDC sign-in (Keycloak, auth code + PKCE) through a Next.js BFF; tokens never reach the browser.
- Tenants, companies and projects with role-based authorization (owner/admin/member/auditor).
- Tenant isolation enforced in the API **and** in PostgreSQL (FORCE RLS + composite tenant keys).
- Optimistic concurrency (ETag/If-Match), idempotent creates, keyset pagination, RFC 9457 errors.
- Append-only audit and transactional outbox for every change.

## Repository layout

| Path                     | Purpose                                                                       |
| ------------------------ | ----------------------------------------------------------------------------- |
| `crates/`                | Rust backend libraries, database migration, key rotation and sandbox binaries |
| `apps/api`               | Build and launch scripts for the Rust control-plane API in `crates/api`       |
| `apps/web`               | Next.js App Router BFF + workspace UI                                         |
| `packages/domain`        | Framework-free rules: slugs, roles, statuses, error codes                     |
| `packages/contracts`     | Zod DTOs shared by API/web; OpenAPI 3.1 document                              |
| `packages/authz`         | Role → action policy                                                          |
| `packages/database`      | Kysely client, migrations, RLS transaction scope, identity functions          |
| `infrastructure/compose` | Local Postgres + Keycloak (DEV-ONLY credentials)                              |
| `tests/`                 | Real-database migration, security, integration, contract and browser tests    |
| `docs/`                  | PRD, SAD, ADRs, threat model, runbooks, design concepts, milestone reports    |

Further packages from SAD §17 (agent runtime, catalog, integrations, knowledge) are created in
their milestones, not as empty placeholders (ADR-0021).

## Quick start

See [docs/runbooks/local-setup.md](docs/runbooks/local-setup.md). Short version:

```bash
corepack enable && pnpm install --frozen-lockfile && cp .env.example .env
pnpm infra:up && (set -a; . ./.env; set +a; pnpm db:migrate)
pnpm --filter './packages/*' build && pnpm dev     # http://localhost:3000
pnpm verify                                        # full quality gate
```

Verified on macOS arm64 only so far.
