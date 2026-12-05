# Milestone 1 report — Foundation

**Date:** 2026-11-17 · **Branch:** `feat/m1-foundation` · **Status:** engineering acceptance criteria met;
**human design and security sign-off (M1-20) pending**. M2 has not been started.

## Outcome (SAD §19 M1 outcome)

A developer can clone the repository, start the local stack, authenticate through a real OIDC
provider, create a tenant, company and project, read and update authorized records, observe
audit activity, and prove that another tenant cannot access the data. No model invocation or
simulated agent work exists anywhere in the code or UI.

## Ticket status

| Ticket | Deliverable                               | Status                                                       | Evidence                                                                                                     |
| ------ | ----------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| M1-01  | Workspace, toolchain pins                 | Done                                                         | `package.json` (pnpm 12.16.1, Node 24), frozen-lockfile install in clean clone                               |
| M1-02  | ADRs, boundary lint, runbooks             | Done                                                         | `docs/architecture/adr/`, `eslint.config.mjs`, `tests/boundaries/*`                                          |
| M1-03  | Compose + Postgres volume                 | Done                                                         | `tests/ops/persistence.sh` PASS                                                                              |
| M1-04  | Keycloak realm                            | Done                                                         | realm import; issuer/audience/back-channel verified; e2e login                                               |
| M1-05  | Typed env validation                      | Done                                                         | `apps/api/src/config/env.test.ts`, `apps/web/src/server/env.ts`                                              |
| M1-06  | Migration framework                       | Done                                                         | `tests/migrations/framework.test.ts` (fresh, re-run, upgrade with data)                                      |
| M1-07  | Core schema                               | Done                                                         | `tests/migrations/constraints.test.ts`                                                                       |
| M1-08  | Tenant scope + RLS                        | Done; independently reviewed                                 | `tests/security/{rls.sql,db-privileges,pool-leak}.test.ts`                                                   |
| M1-09  | API shell, errors, health                 | Done                                                         | `tests/integration/{errors,health}.test.ts`                                                                  |
| M1-10  | JWT verification, user mapping            | Done                                                         | `jwt-verifier.test.ts` (12 negatives), `auth.api.test.ts`                                                    |
| M1-11  | Authorization policy                      | Done                                                         | `policy.test.ts` (24-case matrix), isolation suite                                                           |
| M1-12  | Tenant creation + idempotency             | Done                                                         | `m1-api.test.ts`, `rate-limit.test.ts`                                                                       |
| M1-13  | Company CRUD + concurrency + audit/outbox | Done                                                         | `m1-api.test.ts`                                                                                             |
| M1-14  | Project CRUD                              | Done                                                         | `m1-api.test.ts`                                                                                             |
| M1-15  | Contracts + OpenAPI 3.1                   | Done                                                         | `tests/contracts/openapi.test.ts` (served routes = documented routes)                                        |
| M1-16  | Web BFF + UI                              | Done; design approval pending                                | `docs/design/m1-concepts.md` (removed 2026-12-05; see git history), `docs/design/m1-screens/` (at `0890052`) |
| M1-17  | Automated suites + browser acceptance     | Done                                                         | `tests/e2e/m1-journey.spec.ts`                                                                               |
| M1-18  | CI + quality gates                        | Done locally; **CI not yet executed** (no remote)            | `scripts/verify.sh`, `.github/workflows/ci.yml`                                                              |
| M1-19  | Backup/restore, runbooks                  | Done                                                         | `scripts/restore-test.sh` PASS, `docs/runbooks/`                                                             |
| M1-20  | Review + sign-off                         | Engineering review done (see below); **human sign-off open** | this report                                                                                                  |

## SAD §19.3 acceptance journey — how each step is proven

| Step                                                                    | Proof                                                                                                             |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| 1 Clean environment                                                     | `pnpm verify` in a fresh clone with the database volume deleted first: exit 0                                     |
| 2 OIDC login, server-held session                                       | e2e logs in through the Keycloak form; cookie test proves httpOnly/SameSite, no token in DOM or `document.cookie` |
| 3 Tenant/company/project persisted after refresh                        | e2e creates Alpha → Company A → Project A1, reloads                                                               |
| 4 Second identity cannot see Alpha, even with guessed UUIDs             | e2e (5 URLs → Not found) + API matrix of 12 cross-tenant routes → identical 404                                   |
| 5 Beta cannot create in Alpha; direct SQL cannot insert cross-tenant FK | API matrix + `rls.sql.test.ts` (composite FK 23503, RLS 42501, forged-context)                                    |
| 6 Audit has actor, tenant, correlation; no secrets                      | `m1-api.test.ts` audit/outbox assertions                                                                          |
| 7 Stale update → precondition failure, no clobbering                    | API 412/428 tests, concurrent PATCH race (exactly one 200), e2e two-tab conflict UI                               |
| 8 Restart persistence + restore into disposable DB                      | `tests/ops/persistence.sh`, `scripts/restore-test.sh`                                                             |

## Tests executed (actual results, 2026-11-17, clean clone, fresh volume)

| Suite                                                                                   | Command                          | Result                                                                |
| --------------------------------------------------------------------------------------- | -------------------------------- | --------------------------------------------------------------------- |
| Format / lint / boundaries                                                              | `pnpm format:check && pnpm lint` | pass, 0 warnings                                                      |
| Typecheck (strict, all workspaces)                                                      | `pnpm typecheck`                 | pass                                                                  |
| Unit                                                                                    | `pnpm test:unit`                 | **172 passed** (14 files)                                             |
| Migrations + security + integration + contracts (real Postgres 17.12 + Keycloak 26.8.1) | `pnpm test:db`                   | **115 passed** (13 files)                                             |
| Browser acceptance + axe WCAG 2.2 AA (critical/serious = 0), production builds          | `pnpm test:e2e`                  | **3 passed**                                                          |
| Persistence across restart                                                              | `tests/ops/persistence.sh`       | PASS                                                                  |
| Backup → restore drill                                                                  | `scripts/restore-test.sh`        | PASS (row counts, ledger, RLS flags, policies identical)              |
| Dependency audit (gate: high)                                                           | `pnpm audit --audit-level=high`  | pass; 1 moderate dev-only (see open items)                            |
| Secret scan, git history                                                                | gitleaks v8.30.1                 | no leaks                                                              |
| Performance smoke (not gated)                                                           | `scripts/perf-smoke.ts`          | p95 8.2–10.2 ms for 4 CRUD endpoints (`docs/runbooks/performance.md`) |

Bugs found by these tests during development (all fixed, with regression tests): a plpgsql
trigger that referenced a column missing on one table; `INSERT … RETURNING` blocked by RLS in
tenant bootstrap; a role-less element with `aria-label` (axe); CSP `form-action` blocking the
sign-out redirect to the IdP (twice: once in dev, once because Next bakes `headers()` at build
time); `next@16.4.3` affected by GHSA-mfr8-8qww-v76h (upgraded to 16.4.5).

## Independent reviews

1. **Database security review (M1-08 checkpoint):** 0 critical, 0 high, 3 medium, 5 low.
   Fixed: RLS now requires active membership; tenant bootstrap is a definer function and the
   runtime has no INSERT on tenants/memberships; closed default privileges; audit actor bound to
   caller; migrator fails loudly under RLS; RLS coverage test discovers tables instead of
   hard-coding them. Accepted with rationale: see `docs/architecture/threat-model-m1.md`.
2. **Final code review (M1-20):** verdict "request changes"; all confirmed findings fixed.
   - Critical, confirmed: concurrent retries with one Idempotency-Key returned 409 instead of
     a replay. Fixed with a per-(user, key) advisory lock. The new overlapping race test (6 × 5
     rounds, all three create endpoints) fails on the old code (4/5 failed) and passes now.
   - Fixed: stale session cookie chunks were never deleted from a fresh response jar.
   - Fixed: rate limit charged replays; idempotency hash was sensitive to UUID case.
   - Fixed: stale tenant list after creation; API 400s shown as "not found".
   - Documented, not fixed: keyset pagination can miss a row inserted by a slow concurrent
     transaction whose `created_at` precedes an already-served cursor (see open items).
3. **Final application security review (M1-20):** 0 critical, 0 high, 1 medium, 4 low, all
   addressed.
   - Medium: refresh-token rotation race. Cookies are no longer cleared on refresh failure;
     the user re-authenticates silently through the IdP SSO session.
   - `__Host-` cookie prefix whenever cookies are Secure.
   - TenantGuard is now default-deny: every route needs `@RequireAction` or `@NoTenant`.
   - Idempotency is bound to the tenant.
   - HSTS on https.
   - Prototype-safe query lookup.
   - The DEV/TEST-ONLY insecure-issuer flag was dead config (a scripted edit had silently not
     applied); it is now wired and covered by the production-build e2e run.
   - Not changed: the per-request user upsert. It already reads first and writes only when the
     display name changes. A general per-user rate limit is listed under open items.

## Decisions taken (user-approved or documented defaults)

ADR-0016 BFF sessions, ADR-0017 `X-Tenant-Id`, ADR-0018 Kysely (user-approved 2026-11-16);
ADR-0019 idempotency store, ADR-0020 identity functions (amended after review), ADR-0021
packages-on-demand (defaults, reversible). SAD §26 records how the implementation differs
from the SAD baseline.

## Open items and blockers

**Needs a human decision or action**

- M1-20 sign-off: founder/design approval of `docs/design/m1-concepts.md` (removed 2026-12-05; see git history) (Concept B) and
  security-owner approval of the threat model and accepted risks.
- Push to a remote and confirm CI runs green. The workflow exists but has never executed.
  The GitHub MCP connection also failed authentication in this session.
- PRD §28 "Approval checklist before code" is still unticked. M1 proceeded on your explicit
  instruction; M2 should wait for it.

**Known limitations (tracked, not blocking M1)**

- Verified on macOS arm64 only; Linux/Windows untested.
- Moderate dev-only advisory: `eslint → minimatch` (GHSA-g3hv-75wg-m249). It does not affect runtime; upgrade when eslint ships a fix.
- Rate limiter is in-process, so it is correct only for a single API replica.
- CSP uses `'unsafe-inline'` scripts; move to nonces.
- Membership management (invite, role change, suspend) has no API. Tests arrange memberships directly in SQL.
- Idempotency records are not yet expired, and no cleanup job exists.
- Outbox events are written but not yet published (no consumer exists until M3).
- Keyset pagination under concurrent inserts can skip a late-committing row (transaction-start
  `created_at`). Acceptable for M1 lists; use a commit-ordered key before lists drive automation.
- No general API rate limit (only tenant creation). Add at the edge or in the API before beta.
- Parallel token refreshes near expiry: losers re-authenticate via SSO (one extra redirect).

**Contradictions to resolve before later milestones** (from the plan, §1.1)

- Task state `review` (PRD) vs `in_review` (SAD).
- Capability states `expired` and `cancelled`.
- `access_grants` vs `integration_grants` naming.

## Next milestone (not started)

M2 Application catalog (SAD §7.1/§8.2 M2): products, applications, repositories, interfaces and
immutable versioned contracts, data assets, evidence and provenance, scoped catalog search, and
cross-tenant catalog negatives. It is blocked on the M1 sign-off above.

## Founder direction (2026-11-17)

The founder instructed: continue through all milestones without stopping. M2 work proceeds on that
instruction. Formal design approval and security-owner sign-off are still recorded as open items
rather than assumed.
