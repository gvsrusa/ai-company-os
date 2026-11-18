# Completion Phase 2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close every remaining item that does not need someone else's system, account or signature. This covers:
- the release blocker for private pools (RUN-012);
- the limits recorded for INT-001, LIF-009 and RUN-009;
- the parked follow-ups;
- UI for API-only features;
- Linux verification;
- publishing the branch for review.

**Architecture:** Same modular monolith and constraints as `docs/superpowers/plans/2026-11-17-prd-completion.md`. Migrations continue from `0030`, ADRs from `0046`.

**Tech Stack:** Unchanged. No new runtime dependencies.

**Spec:** `docs/product/PRD.md`, `docs/architecture/SAD.md`, `docs/product/traceability.md`, `docs/milestones/PRD-completion-report.md`.

## Global Constraints

The rules in the previous plan's Global Constraints apply unchanged:
- `CLAUDE.md`
- FORCE RLS with `auth.current_tenant_id()` AND `auth.is_active_member()`
- composite FKs
- `.strict()` Zod
- RFC 9457 errors
- Idempotency-Key on creates, If-Match on versioned rows
- `recordChange` audit
- negative tests (other tenant 404, wrong role 403, stale 412)
- no fakes or placeholders
- real Postgres and Keycloak in tests
- exact pinned versions, ≥ 14 days old
- package boundaries
- ADR for architecture changes
- git identity `Venkata Subbarao Gorantla <gvsrusa@gmail.com>`, with commits ending `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`
- never edit committed migrations
- every new feature flag treats unset `NODE_ENV` as production

## Review Focus

1. Pool HTTPS transport: a pool token must never fetch or complete another pool's, tenant's or run's job, and results must be re-validated.
2. The encrypted secret store must never return plaintext through any API, log, audit, outbox or error.
3. Service-credential build ingestion: an application may report only for itself.
4. UI forms must keep server-side authorization. UI hiding is not security. All new pages must pass axe.
5. Linux verification must run the real suites, not a subset presented as the whole.

---

### Task 1: Private pools over HTTPS instead of Temporal (RUN-012 release blocker)

**Files:** migration, `apps/api/src/runtime/pools.*`, `apps/worker` (activities, pool, private-main), contracts, OpenAPI, ADR (supersedes the ADR-0035 transport), tests.

- Pools no longer connect to Temporal.
- When a run is bound to a pool, the platform worker's activity writes a `pool_jobs` row and waits for the result with heartbeats. The row holds the run, step seq, kind (`model_step` | `workspace_tool` | `run_tests` | `prepare_workspace` | `publish`), the minimal input already defined by `pool-contract.ts`, a status (`queued` | `leased` | `completed` | `failed` | `expired`), a lease expiry, and the result.
- The pool authenticates with its bearer token over HTTPS to two endpoints:
  - `POST /v1/worker-pools/jobs/lease` claims the next job of *its own* pool (`FOR UPDATE SKIP LOCKED`, lease 60 s, renewable).
  - `POST /v1/worker-pools/jobs/:id/result` (or `/fail`) is accepted only for a job leased by that pool and still unexpired, exactly once.
- Results are re-validated with the existing Zod contracts.
- Expired leases are re-queued at most N=3 times, then fail the step visibly.
- `WORKER_POOLS_ENABLED` stays as an operator switch. The Temporal mTLS requirement for pools and the release blocker are removed, and the ADR records why.
- Keep the IP and pool rate limits.
- Tests:
  - cross-pool, cross-tenant and wrong-run access refused;
  - duplicate result → 409;
  - lease expiry → re-queue → fail after 3;
  - the separate-process private worker with no Temporal and no DB env completes a run, with the scripted model and live Ollama (guarded);
  - revoked token stops leasing.
- Update traceability RUN-012 to DONE.

- [ ] TDD, implement, ADR, commit.

### Task 2: Encrypted tenant secret store (INT-001)

**Files:** migration, `packages/integrations/src/secrets.ts`, new `apps/api/src/secrets/` module, contracts, web page, tests, ADR.

- Add a new reference scheme, `vault:<name>`, for tenant-scoped secrets stored in a new `tenant_secrets` table.
- Values use envelope encryption:
  - a per-secret random data key encrypts the value (AES-256-GCM);
  - the data key is encrypted by a master key from `SECRET_STORE_MASTER_KEY_REF` (an `env:` reference, platform-level, 32-byte base64);
  - `key_version` supports master-key rotation via `POST /v1/admin/secret-store/rotate`, operator-only (management port only).
- The API is write-only:
  - `PUT /v1/companies/:id/secrets/:name` (owner/admin) sets or replaces the value;
  - `GET` lists names, versions and timestamps, never values;
  - `DELETE` revokes.
- Resolution (`resolveTenantSecret`) supports `vault:` for the owning tenant only, through a narrow decrypt path in the API and worker.
- Plaintext never appears in responses, audit, outbox, logs or errors. Add a test that greps all those sinks after a set-and-use.
- Connections, model endpoints and signal sources accept `vault:` references.
- Update the INT-001 traceability row.

- [ ] TDD, implement, ADR, commit.

### Task 3: Applications report their own builds and deployment status (LIF-009)

**Files:** releases module, grants/service-token verification, contracts, tests, ADR-0038 amendment.

- A deployed application may `POST /v1/applications/:id/builds` and `POST /v1/deployments/:id/report` (`provider='none'`, non-production only, unless the production report is co-signed by an owner/admin approval) using a short-lived service token.
- The token is ES256 (M5 JWKS), audience `builds:<applicationId>`, from its own service credential.
- The `sub` must equal the application, and the credential must be active.
- Add a token exchange path for the audience `builds:<id>` that does not need an access grant: the credential's own application only.
- Tests: an app reporting for another app → 403; an expired or revoked credential → 401; production report rules.
- Update the LIF-009 traceability row.

- [ ] TDD, implement, commit.

### Task 4: Quality-aware routing from review outcomes (RUN-009)

**Files:** migration, worker or API hook on task acceptance and rejection, routing, tests, ADR-0034 amendment.

- Record per model route the human review outcome of runs whose task was reviewed:
  - `accepted` is a positive signal;
  - `in_review → ready` (rework) is a negative signal.
- Store this in `model_quality_stats` per company.
- `observed` routing ranks by review acceptance rate, then success rate, then p50 latency, then cost.
- A route needs at least 5 reviewed samples; otherwise it keeps its configured order.
- Tests: ordering changes after recorded outcomes; another company's stats are never used.
- Update the RUN-009 traceability row.

- [ ] TDD, implement, commit.

### Task 5: Parked follow-ups

**Files:** as each item names. Tests for each.

1. **Owner-role guard.** The API's production guard against `DATABASE_URL` using `aicos_owner` must use the raw `NODE_ENV`, with unset meaning production.
2. **Scheduled tracker sync.** Links flagged `needs_sync` are synced by the service principal through the claim/lease loop pattern (ADR-0037). Add `tracker.sync` to the service matrix.
3. **Recurring signals.** A closed signal whose external alert reappears open, with the same `(source, external_id)` and a later `received_at`, reopens as a new signal linked to the prior one. It never silently re-opens the old one.
4. **Held tasks.** When a dependency is accepted, the unblocked-dependents listing includes tasks held by capability `releaseBlocked`.
5. **Empty path segments.** REST allow-list: refuse empty non-trailing path segments (`//`).
6. **Method echo.** Sanitize the method echo in `scopedUrl` errors.
7. **Truncation markers.** Diff truncation always keeps the `analysis-*` limit markers.
8. **Pool offline mid-run.** Add an automated test for the mid-run offline path.
9. **Restricted-knowledge count.** Manual reconciliation reports `restrictedKnowledgeNotMarked` for non-admin humans too.

- [ ] Implement, test, commit.

### Task 6: UI for API-only features

**Files:** `apps/web` pages, server actions and components; e2e spec `tests/e2e/admin-ui.spec.ts` with axe on every new page.

Each page uses the existing UI system, with real data only: empty states, errors and conflict handling (412), and accessible forms. New pages and sections:
- worker pools: create with one-time token display, revoke, status;
- blueprints: capture, versions, dry-run plan view including `weakens`, apply;
- approval policies and execution policy (cost, routing, routes);
- model endpoints;
- tracker links and conflict resolution on the task page;
- event subscriptions with the delivery log and dead-letter retry (add a retry route if missing);
- signal sources and the triage queue;
- agent edit (status, routes, department, reports-to, design role);
- knowledge item edit and invalidate, plus the ingest-failures list;
- asset graph view as an accessible list or tree, not canvas-only;
- requirement links for all subject types;
- secrets (Task 2): names only, set and replace, revoke.

Server actions call the existing API. There is no new authority in the web tier.

- [ ] Implement, e2e with axe, commit.

### Task 7: Linux verification

**Files:** `scripts/verify-linux.sh`, `docs/runbooks/local-setup.md`, report.

- Run the full unit, DB-backed and contract suites inside a `node:24` Linux container (linux/arm64, plus linux/amd64 via emulation if available).
- The container is attached to the compose network, with a fresh `pnpm install --frozen-lockfile` in the container.
- Playwright e2e runs in the official Playwright Linux image, pinned by digest.
- Record the results honestly per suite. Anything that cannot run there gets a reason.
- Windows stays unverified unless a Windows host is available; record that.

- [ ] Script, run, document, commit.

### Task 8: Final documentation, review, verification, publish

**Files:** traceability, completion report, SAD §26, ADR index.

- Update the docs.
- Run the final whole-branch review and the clean-clone `pnpm verify`.
- Push `feat/m1-foundation` to `origin`.
- Open a pull request to `main`, authored as gvsrusa, with a summary and the verification evidence.
- Do not merge.

- [ ] Docs, verify, push, PR.
