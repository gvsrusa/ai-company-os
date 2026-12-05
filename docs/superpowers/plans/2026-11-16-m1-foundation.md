# AI Company OS — Analysis, Roadmap & Milestone 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans (native) with
> reviewer checkpoints. Steps use `- [ ]`. On approval, copy this file to
> `docs/superpowers/plans/2026-11-16-m1-foundation.md` and commit it first.

**Goal:** Deliver M1 Foundation — clone → start local stack → real OIDC login →
create tenant/company/project → authorized read/update → audit → proven tenant isolation.
No AI execution, no fake activity.

**Architecture:** pnpm/Turborepo monorepo. NestJS modular-monolith API + Next.js
App Router BFF web. PostgreSQL with FORCE RLS + composite tenant FKs, Kysely +
reviewed SQL migrations. Keycloak local OIDC. Docker Compose for infra.

**Tech stack (pin exact latest-stable at install, verify APIs via context7):**
Node 24 LTS, pnpm (corepack-pinned), TypeScript strict, NestJS 11, Next.js 16,
React 19, Kysely + `pg`, Zod 4 (runtime validation) + `zod-openapi` (OpenAPI 3.1),
`jose` (JWT verify + cookie encryption), `openid-client` v6 (PKCE), pino,
Vitest, Playwright + `@axe-core/playwright`, Keycloak 26.x, Postgres 17.

**Spec:** `docs/product/PRD.md` (v0.3), `docs/architecture/SAD.md` (v0.2).

---

## 0. Context

Repo is empty except the two specs (already moved into `docs/product/PRD.md`
and `docs/architecture/SAD.md`, uncommitted). The user asked for analysis,
structure, roadmap, requirement→test map, then **M1 only** (M1-01…M1-20),
verified with real test runs.

### Decisions confirmed by user (become ADRs in M1-02)
| ADR | Decision |
|---|---|
| ADR-016 | **BFF session**: Next.js server runs OIDC auth-code+PKCE (openid-client v6); tokens in encrypted (A256GCM via `jose`) httpOnly, Secure-in-prod, SameSite=Lax cookie, chunked if >3.8 KB. Browser never holds access token. Mutations via Server Actions (built-in Origin check) → CSRF covered. Refresh in `proxy.ts`/middleware. |
| ADR-017 | **Tenant context via `X-Tenant-Id` header** on routes without tenant segment. Server verifies active membership first, then `SET LOCAL app.tenant_id`. Wrong tenant → RLS hides row → uniform 404. |
| ADR-018 | **Kysely + hand-reviewed SQL migrations** (Kysely Migrator, raw `sql` in TS files). |

### Defaults I'm taking (documented as ADRs, reversible)
- ADR-019 **Idempotency table** (not in SAD schema): `idempotency_keys(user_id, key, request_hash, status, body, created_at)`, RLS `user_id = app.user_id`; same key+different hash → 422 `idempotency_key_reuse`.
- ADR-020 **Privileged identity path** = SECURITY DEFINER functions in schema `auth` (owned by `aicos_owner`, fixed `search_path`), reading `current_setting('app.user_id')`, never a param: `auth.upsert_oidc_user(issuer, subject, display_name) → uuid`, `auth.membership_role(tenant uuid) → text|null`, `auth.my_memberships() → setof(...)`. `users` table otherwise unreachable by `app_runtime`.
- ADR-021 **Packages created only when they have code** — M1 creates `contracts`, `domain`, `database`, `authz`. SAD's `observability`/`ui` start inside `apps/api`/`apps/web`; reserved packages (agent-runtime, integrations, application-catalog, knowledge) not scaffolded (no placeholders).
- `tenants` table also gets RLS (`id = app.tenant_id`) — stricter than SAD sketch.
- `If-Match` required on PATCH: missing → 428, stale → 412. ETag = `"<version>"`.
- Any authenticated user may create a tenant (self-serve founder); throttled.
- `/health/ready` served on a separate management port (not published to host in compose) → "restricted" without auth complexity.
- Audit is verified via SQL in tests (no `/v1/audit-events` until M6 per SAD).

---

## 1. Analysis

### 1.1 Contradictions / inconsistencies (to fix or track)
1. **Task state names:** PRD ORG-004 `review` vs SAD 9.1 `in_review`. → Use `in_review`, amend PRD wording in M3.
2. **Capability states:** PRD 10B.1 has `expired`/escalation; SAD 9.4 diagram and TS type omit `expired`; TS adds `cancelled`. → Reconcile before M5.
3. **Grant table naming:** PRD 14.1 `access_grants` vs SAD 7.1 `integration_grants`. → Pick one at M5 ADR.
4. **SAD 8.1 routes lack tenant segment** while RLS needs tenant first → resolved by ADR-017.
5. **SAD header links PRD to a chatgpt.com URL** → replace with relative `../product/PRD.md` (doc fix in M1-02).
6. **M1 exit gate:** PRD §20 (startup + isolation/CRUD tests) vs SAD M1-20 (human design/security sign-off). I can produce evidence; **human sign-off remains open** — M1 will be reported "engineering-complete, awaiting sign-off".
7. **PRD "Approval checklist before code" is unticked.** User's instruction is treated as go-ahead for M1 only; checklist stays open for M2+.
8. PRD §18 design bar (two concepts before a major screen) applies to M1 screens → lightweight two-concept doc + chosen rationale (M1-16), human approval pending.

### 1.2 Missing decisions (non-blocking for M1, flagged)
First coding harness/model + licensing (M3); secrets manager for self-host; object store provider (M1 defines nothing executable—interface only when first used, M4); data retention matrix; who approves cross-project grants (M5); contract formats beyond OpenAPI; supported dev hosts (M1 verifies macOS arm64 only — README will say so).

### 1.3 Implementation risks
| Risk | Mitigation in M1 |
|---|---|
| Keycloak issuer mismatch browser vs containers (SAD §22) | `KC_HOSTNAME=http://localhost:8080`, `KC_HOSTNAME_BACKCHANNEL_DYNAMIC=true`; API validates issuer `http://localhost:8080/realms/aicos`, fetches JWKS from `OIDC_JWKS_URL` (internal). API/web run on host in dev. |
| Tenant context leak via pool | Only `SET LOCAL` inside `withTenantTx`; test with pool size 2 + 100 interleaved requests. |
| Cookie size overflow | Chunking + Keycloak lightweight tokens; test asserts cookie < 4 KB/chunk. |
| FK checks bypass RLS | Composite FKs `(tenant_id, company_id)` make cross-tenant refs impossible regardless. Tested with direct SQL. |
| Docker daemon currently **not running** | Start Docker Desktop (`open -a Docker`) at execution start; all integration/e2e depend on it. |
| CI can't be executed here (GitHub MCP auth failing, no remote) | `pnpm verify` runs the exact same steps locally; CI workflow reported as "written, not executed". |

---

## 2. Repository structure (M1 scope; grows per milestone)

```
ai-company-os/
├── apps/
│   ├── api/                 # NestJS: modules identity, tenants, companies, projects, health
│   └── web/                 # Next.js BFF: auth routes, tenant/company/project UI
├── packages/
│   ├── contracts/           # Zod DTOs, problem codes, OpenAPI builder
│   ├── domain/              # slug rules, roles, version guard, domain errors (no deps)
│   ├── database/            # Kysely types, migrations, migrator, withTenantTx
│   └── authz/               # role→permission matrix, can(actor, action)
├── infrastructure/compose/  # dev.yml, postgres init (roles), keycloak realm json
├── scripts/                 # backup/restore test, perf smoke, verify
├── tests/{integration,security,contracts,e2e,fixtures}/
├── docs/{product,architecture/adr,runbooks,design,superpowers/plans}/
├── .github/workflows/ci.yml
├── CLAUDE.md  README.md  pnpm-workspace.yaml  turbo.json  tsconfig.base.json
```
Later: `apps/worker` (M3); `packages/application-catalog` (M2), `agent-runtime` (M3), `integrations` (M4), `knowledge` (M2/M5), `ui` when shared.

---

## 3. Milestone roadmap

| M | Deliverable | Exit gate (tests) |
|---|---|---|
| M0 | ADRs 001–021, threat model, req→test matrix (this doc), M1 concepts | Doc review |
| **M1** | Foundation (below) | Startup, OIDC e2e, isolation/CRUD/negative suites, restore test |
| M2 | Catalog: products/apps/repos/interfaces/versions (content digest)/data assets/evidence, provenance+freshness, catalog search | Two registered systems; scoped discovery; cross-tenant catalog negatives; digest immutability |
| M3 | Temporal, worker, one model + one harness adapter, run events, budgets, policy gateway, tasks state machine | Recoverable run after worker kill; denied tool; cancel; budget stop |
| M4 | Design workflow, Playwright visual QA, GitHub adapter (webhooks/inbox), sandbox, PR loop | Real PR with evidence; webhook replay dedupe; sandbox escape negatives |
| M5 | Grants, Product B integration, dependency edges, contract diff/impact, capability requests (CAP-001–011) | Breaking change flags known consumer + unknown coverage; capability request closes only after consumer verification; Team B write denied |
| M6 | Approval center, telemetry, reconciliation, backup/restore drill, failure injection | Full two-app + missing-capability scenario repeatable |

## 4. Requirement → test map

**M1 (implemented now):**
| Req | Test (file) |
|---|---|
| ORG-001 company/membership RBAC | `tests/integration/companies.test.ts`, `packages/authz/src/policy.test.ts` |
| SEC-001 / NFR-001 / SEC-012 isolation | `tests/security/tenant-isolation.api.test.ts`, `tests/security/rls.sql.test.ts`, `tests/security/pool-leak.test.ts` |
| SEC-002 least privilege | `tests/security/db-privileges.test.ts` (app_runtime: no BYPASSRLS, not owner, no UPDATE/DELETE on audit) |
| JWT validation (SAD 15.2) | `apps/api/src/identity/jwt-verifier.test.ts` (wrong iss/aud/expired/alg none/tampered) + `tests/security/auth.api.test.ts` |
| OPS-001 / SEC-006 / NFR-011 audit + correlation | `tests/integration/audit-outbox.test.ts` |
| Optimistic concurrency (PRD 14 constraints) | `tests/integration/companies.test.ts` (412/428), `tests/migrations/version-trigger.test.ts` |
| SAD 8.3 idempotency, pagination, problem details | `tests/integration/idempotency.test.ts`, `pagination.test.ts`, `errors.test.ts` |
| SAD 8 contracts / OpenAPI | `tests/contracts/openapi.test.ts` |
| Migrations fresh/upgrade/constraints | `tests/migrations/*.test.ts` |
| NFR-006 a11y, journey 19.3 | `tests/e2e/m1-journey.spec.ts` (axe: 0 critical/serious) |
| NFR-005 perf smoke | `scripts/perf-smoke.ts` (records p95; documented, not gated) |
| NFR-007 one-command verify | `pnpm verify` |
| SAD 18.3 restore | `scripts/restore-test.sh` |

**Later:** LIF-001–005/INT-004/KNW-* → M2 catalog suites; RUN-001–011/SEC-004 → M3 runtime + fault injection; DES-*/LIF-003/INT-002–003/011 → M4; LIF-006–007/INT-009–010/CAP-001–011/NFR-012/SEC-010–011 → M5 negative + seeded-benchmark suites; OPS-002–003/NFR-003–004 → M6. (Full matrix kept per PRD §28.)

---

## 5. Global constraints (verbatim from spec, apply to every task)
- "Never accept an arbitrary tenant_id or company_id from a JSON body as proof of authority."
- Runtime DB role cannot BYPASSRLS and does not own tables; ENABLE + FORCE RLS on tenant tables; `SET LOCAL` in a transaction; missing context denies.
- Migrations run with a distinct privileged role, never API credentials.
- Status codes: 400 validation, 401 unauthenticated, 403 denied, 404 undisclosed, 409 conflict, 412 stale, 429 quota. RFC 9457 problem details with stable `code` + `correlationId`.
- Tenant slug `^[a-z0-9][a-z0-9-]{2,62}$`; roles `owner|admin|member|auditor`; membership state `invited|active|suspended`; company status `draft|active|paused|archived`; project status `planned|active|paused|archived`.
- Integration tests use real PostgreSQL, never in-memory DB. Synthetic data only. No committed real secrets (dev-only credentials clearly labelled).
- No "coming soon" fake buttons; no fake metrics or agent activity in UI.
- Strict TS (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`); no `any` escapes in lint.

## 6. Review focus (likely-to-bite inputs → owning task test)
1. **Guessed UUID across tenants on every route** (GET/PATCH/POST child) → uniform 404 body identical to truly-missing → M1-17 `tenant-isolation.api.test.ts` table-driven over all routes.
2. **Suspended/invited member with valid token** → 403/404, not access → M1-11 + M1-08 tests.
3. **Duplicate slug in same tenant (company/project) & same slug in other tenant allowed** → 409 vs 201 → M1-13/14.
4. **Malformed UUID path params / oversized or unknown JSON fields** → 400 (strict Zod), never 500 → M1-15 `errors.test.ts`.
5. **Expired session in browser mid-form** → refresh or redirect to login without losing form/creating duplicates (idempotency key per form submit) → M1-16 e2e.

---

## 7. Milestone 1 tasks (dependency order)

Interface vocabulary used across tasks:
- `packages/database`: `createDb(url): Kysely<DB>`; `withTenantTx<T>(db, ctx: {userId: string; tenantId: string}, fn: (trx) => Promise<T>): Promise<T>`; `withUserTx(db, userId, fn)`; `migrateToLatest(ownerUrl)`.
- `packages/domain`: `Role`, `TenantSlug.parse`, `assertVersion(expected, actual)`, `DomainError{code}`.
- `packages/authz`: `type Action = 'tenant.read'|'company.create'|'company.read'|'company.update'|'project.create'|'project.read'`; `can(role: Role, action: Action): boolean`.
- `packages/contracts`: Zod schemas `TenantCreate`, `Tenant`, `CompanyCreate`, `CompanyUpdate`, `Company`, `ProjectCreate`, `Project`, `Me`, `Page<T>`, `Problem`; `buildOpenApi(): OpenAPIObject`.
- API request context: `req.actor = {userId, issuer, subject}`, `req.tenant = {tenantId, role}`, `req.correlationId`.

### M1-01 Repo bootstrap
Files: `package.json` (packageManager pinned, `engines.node >=24`), `pnpm-workspace.yaml`, `turbo.json`, `tsconfig.base.json`, `.nvmrc`, `.editorconfig`, `.gitignore`, `eslint.config.mjs`, `prettier` config, `CLAUDE.md`, `README.md` skeleton.
- [ ] Start Docker Desktop; `git checkout -b feat/m1-foundation`; commit specs + plan.
- [ ] Scaffold; `pnpm install` → lockfile; verify `pnpm install --frozen-lockfile` on clean clone (`git clone . /tmp…` in scratchpad) succeeds.
- [ ] Commit.

### M1-02 ADRs, boundary lint, runbook skeletons
Files: `docs/architecture/adr/0000-template.md`, ADR-001…005, 013, 014, 016–021; `docs/architecture/threat-model-m1.md`; ESLint `no-restricted-imports` per workspace enforcing SAD 17.1 (web ↛ database; domain ↛ any framework); `tests/boundaries/imports.test.ts`.
- [ ] Failing test: fixture file importing `@aicos/database` from web is reported by ESLint → run → fail → configure → pass. Fix SAD PRD link. Commit.

### M1-03 Compose + Postgres
Files: `infrastructure/compose/dev.yml` (postgres:17 pinned digest, named volume, healthcheck), `infrastructure/compose/postgres/init/01-roles.sql` (creates `aicos_owner` LOGIN, `app_runtime` LOGIN NOBYPASSRLS NOSUPERUSER, DB `aicos`, `aicos_test`).
- [ ] `docker compose -f infrastructure/compose/dev.yml up -d --wait` healthy; insert row, `restart postgres`, row persists (scripted in `tests/ops/persistence.sh`). Commit.

### M1-04 Keycloak
Files: compose service `keycloak` (26.x pinned, `start-dev --import-realm`, hostname v2 settings above), `infrastructure/compose/keycloak/aicos-realm.json`: realm `aicos`, client `aicos-web` (confidential, PKCE S256 required, redirect `http://localhost:3000/auth/callback`, audience mapper → `aicos-api`), client `aicos-test` (direct-grant **test-only**, labelled), users `alice@alpha.test`, `bob@beta.test`, `carol@alpha.test` (dev passwords in `.env.example`, marked non-secret).
- [ ] Script `tests/ops/oidc-smoke.ts`: discovery `iss == http://localhost:8080/realms/aicos`; direct-grant token has `aud` containing `aicos-api`; backchannel JWKS reachable at `http://keycloak:8080` from a container. Commit.

### M1-05 Typed env config
Files: `apps/api/src/config/env.ts`, `apps/web/src/server/env.ts` — Zod schemas (`DATABASE_URL`, `OIDC_ISSUER`, `OIDC_AUDIENCE`, `OIDC_JWKS_URL`, `CURSOR_HMAC_KEY` ≥32 bytes, `MGMT_PORT`; web: `SESSION_KEY`, `OIDC_CLIENT_ID/SECRET`, `API_BASE_URL`). `loadEnv(source): Env` throws listing invalid keys (never values).
- [ ] Tests: missing key → throws naming key; short HMAC key → throws; error message excludes value. Commit.

### M1-06 Migration framework
Files: `packages/database/src/migrator.ts` (`migrateToLatest`, `migrateTo(name)`), `bin/migrate.ts`, root script `db:migrate` (uses `DATABASE_OWNER_URL`).
- [ ] Tests `tests/migrations/framework.test.ts`: fresh DB → latest; re-run → no-op; partial-then-latest with data present → succeeds. Uses per-test throwaway DB created from template. Commit.

### M1-07 Core schema migration
File: `packages/database/src/migrations/0001_core.ts` — SAD §7 SQL verbatim plus: `version`/`updated_at` trigger (`BEFORE UPDATE`: `NEW.version = OLD.version + 1`, `NEW.updated_at = now()`), `idempotency_keys`, audit append-only trigger (raise on UPDATE/DELETE), `REVOKE ALL` then minimal `GRANT` to `app_runtime`. Kysely `DB` types in `src/schema.ts`.
- [ ] Tests `tests/migrations/constraints.test.ts`: bad slug rejected; duplicate `(tenant_id, slug)` rejected; project with `(tenantB, companyA)` FK rejected; invalid status rejected; update bumps version; audit UPDATE raises. Commit.

### M1-08 Tenant scope + RLS (security core) — **reviewer checkpoint after**
File: `0002_rls.ts` — ENABLE+FORCE RLS on tenants, memberships, companies, projects, audit_events, outbox_events, idempotency_keys; policies per SAD §5.3 (`nullif(current_setting('app.tenant_id', true), '')::uuid`); `auth.*` SECURITY DEFINER functions (ADR-020). `packages/database/src/tenant-tx.ts` implements `withTenantTx`/`withUserTx` using `set_config(..., true)` (≡ SET LOCAL, parameterizable).
- [ ] Tests `tests/security/rls.sql.test.ts` (as `app_runtime`): no context → 0 rows & insert denied; tenant B ctx → A rows invisible, update affects 0; cross-tenant FK insert fails; `auth.membership_role` returns null for non-member/suspended. `tests/security/db-privileges.test.ts`. `tests/security/pool-leak.test.ts`: pool max 2, 100 interleaved A/B txs, each sees only own rows; after tx, `current_setting('app.tenant_id', true)` is empty.
- [ ] Dispatch `agent-skills:security-auditor` on migrations + tenant-tx; fix findings. Commit.

### M1-09 API shell
Files: `apps/api/src/main.ts`, `app.module.ts`, `common/problem.filter.ts` (RFC 9457, `code`, `correlationId`, no stack), `common/correlation.middleware.ts` (accept valid UUID `X-Request-Id` else generate; echo header), pino logger with redaction of `authorization`, `cookie`, `set-cookie`; `health/mgmt-server.ts` (node:http on `MGMT_PORT`: `/health/live`, `/health/ready` → `SELECT 1`, body `{status}` only); public `/health/live`.
- [ ] Tests: unknown route → problem JSON 404 with correlationId; thrown internal error → 500 without message/stack; ready → 503 when DB URL points to closed port. Commit.

### M1-10 JWT verification + user mapping
Files: `apps/api/src/identity/jwt-verifier.ts` (`createVerifier({issuer, audience, jwks})` via `jose.jwtVerify`, algorithms `['RS256','ES256']`, clockTolerance 30s), `auth.guard.ts` (Bearer only; calls `auth.upsert_oidc_user` in `withUserTx`), `me.controller.ts` (`GET /v1/me` → `Me` from `auth.my_memberships()`).
- [ ] Unit tests with local `jose` keypair JWKS: wrong iss, wrong aud, expired, nbf future, alg none, tampered payload, unknown kid → reject. Integration: real Keycloak token → 200 `/v1/me`; same subject twice → one user row. Commit.

### M1-11 Authorization policy
Files: `packages/authz/src/policy.ts` (matrix: owner/admin all; member read + project.create; auditor read only), `apps/api/src/tenancy/tenant.guard.ts` (requires `X-Tenant-Id` UUID or `:tenantId` param; `auth.membership_role`; non-member → 404 problem `not_found`; role lacks action → 403), `@RequireAction(action)` decorator.
- [ ] Table test of full matrix; guard tests: missing header 400, non-member 404, suspended 404, auditor PATCH 403. Commit.

### M1-12 Tenant creation
Files: `apps/api/src/tenants/{controller,service}.ts`: `POST /v1/tenants` (server-generated id; one tx: tenant + owner membership + audit `tenant.created` + outbox `TenantCreated`), `GET /v1/tenants/:tenantId`. Idempotency interceptor `common/idempotency.interceptor.ts` (ADR-019) applied to all POST creates. Throttle 10/min/user on tenant create.
- [ ] Tests: creator becomes owner atomically (inject failure after membership insert → nothing persisted); same Idempotency-Key+body → same 201 body, one row; same key different body → 422; duplicate slug → 409; 11th call/min → 429. Commit.

### M1-13 Company CRUD
Files: `apps/api/src/companies/*`: `POST/GET /v1/tenants/:tenantId/companies` (keyset pagination, cursor = base64url(JSON{createdAt,id}) + HMAC-SHA256 tag; tampered → 400), `GET/PATCH /v1/companies/:companyId` (X-Tenant-Id; ETag/If-Match; `UPDATE … WHERE id=$1 AND version=$2`, 0 rows → re-read: absent → 404 else 412). Each mutation writes audit + outbox in same tx.
- [ ] Tests: create/read/list (page size 2 over 5 rows, no dupes/gaps); PATCH stale → 412 and row unchanged; no If-Match → 428; member PATCH → 403; audit row has actor, tenant, correlation, no token. Commit.

### M1-14 Project CRUD
Files: `apps/api/src/projects/*`: `POST/GET /v1/companies/:companyId/projects`, `GET /v1/projects/:projectId`. Company resolved under tenant RLS first (404 if invisible); tenant_id taken from context, never body.
- [ ] Tests: body containing `tenantId`/`companyId` → 400 (strict schema); create under other tenant's company → 404; duplicate slug in company → 409; same slug in other company → 201. Commit.

### M1-15 Contracts + OpenAPI
Files: `packages/contracts/src/*.ts` (all DTOs `.strict()`), `openapi.ts` (`buildOpenApi()` from zod-openapi), `apps/api` serves `/v1/openapi.json`; `ZodValidationPipe`.
- [ ] `tests/contracts/openapi.test.ts`: document validates as OpenAPI 3.1; every controller route appears in doc (route introspection vs doc paths); recorded integration responses parse with response schemas. Commit.

### M1-16 Web (design → build)
Pre-step: `docs/design/m1-concepts.md` (removed 2026-12-05; see git history) — two distinct directions (e.g. "Ledger": dense tabular, monospace IDs; "Workbench": split-pane navigator) with tradeoffs + chosen rationale + token spec (invoke `frontend-design` skill). Human approval noted as pending.
Files: `apps/web/src/server/{oidc.ts,session.ts,api-client.ts}` (session: `sealSession/openSession`, chunked cookie), `app/auth/{login,callback,logout}/route.ts` (state+nonce+PKCE verifier in short-lived sealed cookie), `proxy.ts` (refresh near expiry; unauthenticated → /auth/login), pages: `/` (tenant picker or onboarding), `/t/[tenantId]` (companies list + create form), `/t/[tenantId]/c/[companyId]` (detail, edit w/ conflict message showing current values, projects list + create), `/t/[tenantId]/p/[projectId]`. Server Actions carry an idempotency key generated per form render. Explicit empty/loading/error states; skip-link, labelled fields, visible focus, `aria-live` for form errors; responsive ≥360px.
- [ ] Unit: `session.test.ts` seal/open roundtrip, tamper → null, chunk ≤3800 bytes. Manual run + screenshots desktop 1440 & 390 widths. Commit.

### M1-17 Full automated suites + browser acceptance
Files: `tests/security/tenant-isolation.api.test.ts` (table-driven over every route × {other tenant member, non-member, no token, wrong role}), `tests/e2e/m1-journey.spec.ts` (Playwright: login alice → create Tenant Alpha/Company A/Project A1 → reload persists → logout → login bob → Tenant Beta → navigate to Alpha URLs → 404 page → stale-edit conflict across two tabs → axe on each page: 0 critical/serious), `vitest.workspace.ts`.
- [ ] Run all; every failure fixed at root (no skips/retries). Commit.

### M1-18 CI + quality gates
Files: `.github/workflows/ci.yml` (pinned action SHAs; jobs: lint/typecheck/boundaries, unit, compose-backed integration+security+migrations, e2e, `gitleaks` (pinned image), `pnpm audit --audit-level=high`, build), `scripts/verify.sh` = same sequence locally; root `pnpm verify`.
- [ ] `pnpm verify` green locally; deliberately introduce a lint error and a secret-looking string in a scratch branch → verify fails → revert. Commit.

### M1-19 Ops runbooks + restore
Files: `scripts/backup.sh` (pg_dump -Fc via container), `scripts/restore-test.sh` (restore into fresh `aicos_restore_<ts>`, compare row counts per table + RLS still FORCE'd, drop db), `scripts/perf-smoke.ts` (200 authenticated GET/POST, report p50/p95, env info), `docs/runbooks/{local-setup,migrations,backup-restore,incident-tenant-leak}.md`.
- [ ] Run restore-test → PASS output captured; perf smoke p95 recorded in runbook. Commit.

### M1-20 Review + sign-off package
- [ ] Dispatch `agent-skills:code-reviewer` + `agent-skills:security-auditor` on full branch diff; fix confirmed findings; re-run `pnpm verify`.
- [ ] Write `docs/milestones/M1-report.md`: completed tickets, exact commands + actual results, a11y findings, perf numbers, open items (human design/security sign-off, CI not executed remotely, Windows/Linux unverified, contradictions §1.1). Update SAD §19 status lines + add ADR index. Commit.

---

## 8. Verification (end-to-end)
```bash
open -a Docker   # once
corepack enable && pnpm install --frozen-lockfile
docker compose -f infrastructure/compose/dev.yml up -d --wait
pnpm db:migrate
pnpm verify          # lint, typecheck, boundaries, unit, migrations, integration, security, contracts, e2e, audit, gitleaks
pnpm dev             # manual: http://localhost:3000, login alice@alpha.test
scripts/restore-test.sh
```
M1 accepted only when all of SAD §19.3 steps 1–8 are demonstrated by tests/scripts above with real output; human sign-off items listed as open, not claimed.

## 9. Execution approach
Native execution (tasks are tightly coupled through shared DB/context interfaces), with independent reviewer subagents at M1-08 (security core) and M1-20 (whole branch). Progress reported after each vertical slice (M1-08, M1-14, M1-17, M1-20).
