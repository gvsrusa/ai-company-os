# AI Company OS — engineering guide for agents

Read `docs/product/PRD.md` and `docs/architecture/SAD.md` before changing behaviour. Current
milestone status lives in `docs/milestones/`. Do not start a milestone before the previous one
meets its acceptance criteria.

## Non-negotiables

- Tenant isolation: every tenant table has ENABLE+FORCE RLS whose runtime policy checks
  `auth.current_tenant_id()` AND `auth.is_active_member()`; composite `(tenant_id, …)` FKs.
  Set context only with `withTenantTx`/`withUserTx` (transaction-local). Never accept tenant or
  company ids from request bodies as authority.
- The API connects as `app_runtime`; migrations run as `aicos_owner` (`pnpm db:migrate`).
- Validate every external input with the Zod schemas in `packages/contracts` (`.strict()`).
- Errors are RFC 9457 problems with stable `code`s from `packages/domain/src/errors.ts`.
- No fake data, fake agent activity, placeholder features or "coming soon" side effects.
- Respect package boundaries (enforced by ESLint + `tests/boundaries`): web never imports
  database/authz; domain imports nothing.
- Architectural changes need an ADR in `docs/architecture/adr/`.

## Commands

- `pnpm infra:up` – Postgres + Keycloak; `pnpm test:unit`; `pnpm test:db` (needs infra);
  `pnpm test:e2e`; `pnpm verify` (everything CI runs).
- Pin exact dependency versions; prefer releases ≥14 days old unless a security fix requires newer.

## Testing expectations

Security-relevant changes need negative tests (other tenant, no membership, wrong role, stale
version). Tests use real PostgreSQL and real Keycloak tokens; never mock tenant isolation.
