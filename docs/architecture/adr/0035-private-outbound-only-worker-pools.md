# ADR-0035: Private outbound-only worker pools

- **Status:** Accepted
- **Date:** 2026-11-17
- **Owner:** platform
- **Requirements:** PRD RUN-012 (customer-hosted outbound-only workers for private repositories
  and local model inference); builds on ADR-0006, ADR-0023, ADR-0028, ADR-0034

## Context

Some companies cannot send private code or prompts to platform-hosted inference, or want their
own GPUs and repository tokens to do the work. The platform worker (ADR-0023) holds a run-bound
database role and the envelope key; neither may leave the platform. A customer-hosted worker must
therefore do the model, workspace and sandbox work without database access, reach the platform
only outbound, and never be trusted with anything it returns.

## Decision

1. **Pools are company-scoped rows** (`worker_pools`, migration 0016): a name, a generated
   Temporal task queue `pool-<uuid>`, a token digest and a status (`active`, `revoked`; terminal).
   `POST /v1/companies/{id}/worker-pools` (`policy.manage`, idempotent) returns the token
   `aicos_pool_<256 random bits, base64url>` once; only `sha256:<hex>` is stored, the member role
   cannot read the digest (column grants), audit metadata never contains the token, and an
   idempotent replay answers with `token: null` (`runIdempotent` stores a redacted body).
   `POST /v1/worker-pools/{id}/revoke` is terminal (409 if repeated). List/get need `run.read`.
2. **Heartbeat** `POST /v1/worker-pools/heartbeat`, authenticated only by
   `Authorization: Bearer <pool token>` (public, no tenant context). The API checks the token
   format, then calls `auth.worker_pool_heartbeat(digest, version)`: a flag-gated definer
   function (ADR-0025, flag `pool-heartbeat`) that updates `last_seen_at`/`last_version` of the
   _active_ pool with that digest and returns its id, tenant and queue. Unknown, malformed and
   revoked tokens are one uniform 401. The lookup is an equality match on a SHA-256 digest of a
   256-bit secret through a unique index; timing reveals nothing usable about the token (the
   same reasoning as `auth.service_grants`).
3. **Online** means a heartbeat within `POOL_OFFLINE_AFTER_SECONDS` = 120 s (database clock).
   Starting a run whose agent's pool is offline (or revoked since queueing) fails fast _before_
   any workflow starts: the run ends `failed` / `dispatch_failed` with
   `failure_reason = 'pool_offline: …'`, a `RUN_FAILED` event, the task is `ready` again and the
   API answers 503 with the stable code `pool_offline`. The existing outcome is reused; no new
   enum value.
4. **Agents may set `workerPoolId`** (an active pool of their own company; composite FK
   `(tenant_id, company_id, worker_pool_id)`, 404 otherwise, 409 when revoked). The run records
   the pool at queue time (`agent_runs.worker_pool_id`, immutable for every role).
5. **Activity split by queue.** The `agentRun` workflow stays on the platform queue.
   Database activities (`startRun`, `runTool` authorization and DB tools, `finishRun`, and the
   new `poolStepPlan`/`poolStepRecord`, `poolWorkspacePlan`/`poolWorkspacePrepared`,
   `poolToolRecord`, `poolPublishPlan`/`poolPublishRecord`) run on the platform worker. The
   model call (`poolModelCall`), working-copy preparation (`poolPrepareWorkspace`), workspace
   tools and `run_tests` (`poolWorkspaceTool`) and publication (`poolPublish`) are scheduled on
   the pool's task queue with `scheduleToStartTimeout: 2 minutes`, so a pool that goes offline
   mid-run fails the run with `pool_offline: no private worker of the pool picked up the work…`
   instead of waiting. The platform re-reads the pool on every plan step: revocation takes effect
   at the next step (`PoolUnavailable`).
6. **Pools receive only what one step needs**: messages and tool specs; the route plus, for an
   `openai-compatible` route, the endpoint's base URL, prices and _credential reference name_;
   and a repository coordinate `(tenant, run, owner, name, credentialRef)` without a token. The
   pool resolves references from its own environment with `resolveTenantSecret` (the tenant
   namespace rule of ADR-0028 still applies, with the tenant carried in the input). A pool
   refuses input for any tenant other than the one its heartbeat returned
   (`PoolTenantMismatch`) and any input that fails its strict schema (`PoolInputInvalid`).
7. **Results are data and are re-validated** by the platform worker with strict Zod schemas
   (`apps/worker/src/pool-contract.ts`) before anything is persisted: model outcomes (text and
   size limits, tool-call shape, non-negative integer token counts, adapter identity), workspace
   results (relative paths only, the file that was asked for, size limits), sandbox results and
   pull requests (must be in the run's own repository). An invalid result writes `MODEL_FAILED`
   or `TOOL_FAILED` and fails the run (`PoolResultInvalid`); nothing from it is stored. Tool calls
   proposed by a pool's model still pass the platform's server-side authorization (`runTool`).
8. **Routing and metering keep their rules** (ADR-0034): provider failures come back as data
   (`{ok:false, transient}`), so fallback is decided on the platform within policy, one fallback
   per attempt, `MODEL_STEP_ATTEMPTS` attempts with backoff, the same 8-sequence reservation per
   step and the same event slots. Cost is computed by the platform: an `openai-compatible` route
   at its endpoint's prices, any other route on a pool as local inference (0); a pool's own
   pricing claims are not trusted. A priced call without reported usage fails as on the platform.
9. **Coding runs on a pool** use the pool's own repository token: the pool downloads the
   archive, keeps the working copy, runs workspace tools and the sandbox, commits and opens the
   pull request. The platform stores written content (from the model's own call arguments), test
   logs as artifacts, the PR row, evidence and events. A pool that lost its working copy answers
   `lost`; the workflow rebuilds it from the recorded base commit and writes and retries once.
10. **Entry point** `apps/worker/src/private-main.ts` registers only pool activities (no
    workflows). It refuses to start with `WORKER_DATABASE_URL`, `DATABASE_URL`,
    `DATABASE_OWNER_URL` or `WORKER_ENVELOPE_KEY` set, verifies `PRIVATE_POOL_TOKEN` with a
    heartbeat before polling (and takes its queue and tenant from the answer), heartbeats every
    30 s, and stops when the token is rejected. `ALLOW_LOOPBACK_MODEL_ENDPOINTS` defaults to on
    for a private worker (its loopback is the customer's own host). A **test-only** switch
    `AICOS_PRIVATE_POOL_TEST_MODEL=scripted:<text>` serves the `test:scripted` route with a fixed
    answer for the separate-process integration test; it is refused when `NODE_ENV=production`.
    Optional compose profile `private-pool` builds and runs it (`infrastructure/compose`).

## Alternatives considered

- **Pool calls back into the API for each step** (HTTP work protocol): a second durable work
  protocol beside Temporal, with its own retries and leases. Temporal task queues already give
  outbound-only polling, timeouts and retries.
- **Run the whole workflow on the pool:** the workflow's activities need the database; the
  pool would need credentials.
- **Send resolved secrets to the pool:** violates RUN-012's intent (customer-held credentials)
  and ADR-0028.

## Trade-offs and costs

- More activities and events per pool step (plan, call, record); the round trips add latency.
- Written files travel twice (model arguments to the platform, then to the pool). A rebuild after
  a lost working copy sends all recorded writes in one activity input (Temporal payload limits
  apply to very large changes).
- Temporal history of a pool run contains the prompt and model output, as for platform runs.

## Known limitations

- **Temporal is shared.** A pool connects to the platform's Temporal namespace; nothing in this
  repository stops a process with network access to Temporal from polling another queue.
  Production deployments must put pools behind Temporal's authorizer (mTLS client certificates
  mapped to claims that allow only `pool-<id>` queues), or a per-tenant namespace; until then a
  pool must be treated as trusted with the queues it can reach. The pool token authenticates the
  heartbeat, not the Temporal connection (ADR-0023's re-evaluation trigger).
- A pool that goes offline mid-step is detected by the activity heartbeat (model calls, 20 s) or
  by the 2-minute schedule-to-start timeout; the run fails rather than moving to the platform.
- The offline-mid-run path (2-minute timeout) has no automated test (too slow); the
  dispatch-time `pool_offline` path is tested.
- In-flight runs across this deploy: as for ADR-0034, drain the queue before deploying workflow
  changes; runs started before 0016 have no pool and keep the platform path.
- The compose profile mounts no Docker socket, so `run_tests` and publication (which verify in
  the sandbox) need the private worker to run directly on a host with Docker.
- No web UI for pools yet; they are managed through the API.

## Verification (tests that prove it)

- `tests/migrations/worker-pools.test.ts`: queue/digest formats, unique tokens, terminal
  revocation, no delete, members never read the digest, tenant isolation, composite agent
  reference, the heartbeat definer function (active only, empty version refused, flag set by a
  caller does not open the owner policies), the run-bound worker reads only its run's pool.
- `tests/integration/private-pool.test.ts`: one-time token (not in the pool row, idempotency
  record or audit), replay `token: null`, heartbeat 401/400/200, cross-tenant 404 and member 403,
  `pool_offline` before workflow start, a run whose model step executes in a **separately
  started private worker process** with no database URL (scripted test model) and, when Ollama
  runs, with real `qwen3:4b`; a malformed pool result failing the run visibly; a coding run on a
  pool (workspace write/read, lost working copy rebuilt, sandboxed tests, PR via the pool's
  token against a local repository stand-in); revocation (401, the running process stops, new
  runs 409, a restart with the revoked token exits); the private worker refusing database
  credentials and the test model in production.
- `apps/worker/src/pool.test.ts`: configuration rules, tenant mismatch and malformed input
  refused, lost working copy reported, credentials resolved only from the pool's environment,
  result schemas.

## Re-evaluation trigger

- Temporal authorizer/mTLS per pool available in the deployment (removes the first limitation).
- Pools needing to serve more than one company, or autoscaled pool fleets.
