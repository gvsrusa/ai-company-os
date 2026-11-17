# Milestone 6 report: Beta reliability

**Date:** 2026-11-17.
**Status:** Exit gate met (engineering). Open: human design and security sign-off, which has been open since M1, and the external blockers below.

## Exit gate (PRD §20)

The gate: "Repeatable complete acceptance scenario with attributable costs and test evidence."

**Acceptance scenario** (`tests/integration/m6-acceptance.api.test.ts`, 7 steps): two applications, a breaking provider change and a missing capability. Everything goes through the public API with real Keycloak tokens and a real Temporal worker.

1. **Breaking change held for approval.** The breaking change is assessed and routed to the consumer team as a migration task. The approval center shows who can decide, and publishing is held until approval.
2. **Consumer asks the owning team.** The consumer team raises a capability request and its migration is blocked. The consumer team cannot point its tasks at the provider's repository.
3. **Provider does the work.** The provider accepts the request. An AI employee runs the provider task. Usage is attributed to the provider's project: 1 run, 300 prompt and 45 completion tokens.
4. **Delivery releases the consumer.** The provider records delivery with a published version and evidence, and the consumer task is released.
5. **Consumer verification closes.** Only the consumer's passing verification closes the request. The audit trail contains every step.
6. **Reconciliation reports failures.** Failures are reported, never hidden.
7. **Tenant isolation.** Operations data stays inside the tenant, and the audit trail is role-restricted.

The model in this scenario is the test-only scripted adapter. That keeps token attribution exact.

The same flow runs with a real local model in the M3 and M4 browser journeys. The M5/M6 decisions are also made in a browser (`m6-reuse.spec.ts`), which runs the axe accessibility check on four pages.

## Delivered

- **Approval center** (`GET /v1/tenants/:id/approvals`, ADR-0027):
  - Lists every pending decision: change proposals, access requests, capability decisions and verifications, and work reviews.
  - Each item carries `canDecide`, which already excludes your own requests.
  - Decisions are taken on the owning record.
- **Audit trail** (`GET /v1/tenants/:id/audit-events`):
  - Keyset pagination, newest first.
  - Readable by owners, admins and auditors. This is enforced by the API and again by an RLS role predicate (migration 0008).
- **Operations summary:**
  - Runs by state.
  - Recent failures.
  - Usage per project.
  - Integration freshness.
  - Count of pending approvals.
  - Cost is shown only as tokens. Local models have no metered price.
- **Reconciliation** (`POST /v1/companies/:id/reconciliation`):
  - Re-reads stale or webhook-invalidated PRs and re-verifies stale repositories.
  - Reports each failure.
  - Runs on demand. A scheduled job needs a service principal, which is deferred.
- **Web:**
  - Approvals and Operations entries in the rail.
  - Approvals page.
  - Operations page with the audit trail.
  - "Refresh now" on Integrations.
- **Failure injection** (`tests/ops/failure-drill.sh`, now part of `pnpm verify`):
  - Postgres is stopped under a running production API. The API stays up and answers `503 not_ready` with `Retry-After`. It recovers by itself when Postgres returns.
  - This drill found a real defect. When the server dropped idle pool connections, the resulting `error` event crashed the API process. The worker had the same defect. Both are fixed in `createDb`.
- **Backup and restore drill:** `scripts/restore-test.sh` restores into a disposable database and checks row counts and FORCE RLS. It passed.
- **Security review** of M4–M6 by an independent reviewer. All findings are fixed, each with a negative test:

  | Severity | Finding                                                 | Fix                                                    |
  | -------- | ------------------------------------------------------- | ------------------------------------------------------ |
  | High     | Secret references controlled by a tenant                | Tenant namespace (ADR-0028)                            |
  | Medium   | The renderer's CSP could be bypassed through `<header>` | CSP sent as a response header; time-bounded evaluation |
  | Medium   | Delivery accepted unrelated evidence                    | Evidence must be provider-scoped                       |
  | Medium   | The release gate passed through a foreign proposal      | Interface and digest checks on every path              |
  | Low      | Service credentials could not be revoked                | Revocation added                                       |
  | Low      | Consumer verification was not tied to the consumer side | Tied to the consumer side                              |
  | Low      | Alternative-version check missing                       | Check added                                            |

  Threat model entries T25–T31 cover these.

## Verification: clean clone on fresh volumes, `pnpm verify`

Run from a fresh `git clone` with `docker compose down -v`, so Postgres, Keycloak and Temporal started empty. `GITHUB_TOKEN` and `AICOS_DEMO_REPO` were set, so the live GitHub and coding suites ran.

| Step                                                                          | Result                                                                                                                                                        |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Format, lint, package boundaries, typecheck, builds                           | pass                                                                                                                                                          |
| Unit                                                                          | 349 passed                                                                                                                                                    |
| DB-backed: migrations, security, integration, contracts                       | 227 passed, 3 skipped. The skips are the "service unreachable" variants, which run only when Ollama or GitHub is absent; the real-service suites ran instead. |
| Browser and axe (production builds, real worker, real models, real GitHub PR) | 7 passed, 2.1 min                                                                                                                                             |
| Persistence across restart; database failure drill; backup/restore drill      | pass                                                                                                                                                          |
| Dependency audit (gate: high/critical)                                        | pass. No known vulnerabilities (`minimatch` pinned to 11.0.4 under ESLint for GHSA-g3hv-75wg-m249).                                                           |
| Secret scan                                                                   | 27 commits, no leaks, no scan errors                                                                                                                          |

**Secret scan:** 27 commits scanned with no errors and no leaks. An earlier run exposed a gate defect. Gitleaks scanned only part of the history, because Docker Desktop's bind mount refused some loose git objects, and it still printed "no leaks found". The gate now scans a packed `--mirror` clone and fails on any gitleaks error.

## Blockers and open items

- **Human sign-off** is still open for design concepts (ADR-0014) and the security review (M1-20 and onward).
- **GitHub Actions** is blocked by account billing, so PR check evidence shows "no checks" (see M4).
- **Generic approvals** for deployment, destructive or money-moving actions are not built. No such action exists yet (ADR-0027).
- **Scheduled reconciliation and per-tenant service principals** are deferred.
- **Platform coverage:** only macOS arm64 has been verified. Windows and Linux hosts have not.
