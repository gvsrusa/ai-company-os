# ADR-0046: Private worker pools over an HTTPS lease/result job protocol

- **Status:** Accepted (supersedes the transport of ADR-0035: decisions 5, 10 and 11 for private
  workers, and its "Release blocker" section)
- **Date:** 2026-11-18
- **Owner:** platform
- **Requirements:** PRD RUN-012; builds on ADR-0023 (run-bound worker), ADR-0025 (flag-gated
  definer functions), ADR-0035 (pools, tokens, re-validation)

## Context

ADR-0035 put each pool's model, workspace and sandbox activities on the pool's own Temporal task
queue. Temporal does not know pool tokens, so any process that can reach Temporal, including
every customer-hosted private worker, could poll the platform queue and other pools' queues and
read or complete every tenant's work. Closing that needed a Temporal authorizer, per-pool mTLS
certificates and TLS-only Temporal: infrastructure this product does not control, recorded as a
release blocker for RUN-012.

The pool never needed Temporal itself: it runs single activities with data in and data out. The
platform already had what the pool needs to be confined: a token that identifies exactly one pool,
and PostgreSQL row-level security.

## Decision

1. **Pools no longer connect to Temporal.** The workflow and every activity stay on the platform
   queue. When a run is bound to a pool, the platform activity `poolJob` (platform worker,
   run-bound role) inserts a `pool_jobs` row inside the run's own scope and waits for its answer,
   heartbeating to Temporal every 500 ms poll. The row holds the run, the step's sequence number,
   the kind (`model_step`, `workspace_tool`, `run_tests`, `prepare_workspace`, `publish`), the
   minimal input already defined by `pool-contract.ts`, a status (`queued`, `leased`,
   `completed`, `failed`, `expired`, `cancelled`), the attempt count, the lease and the result
   (migration 0030). The workflow's plan and record activities are unchanged: the pool's answer is
   still untrusted data re-validated with the `pool-contract.ts` Zod schemas before anything is
   persisted (ADR-0035 decision 7), and the pool is re-checked at record time.
2. **Run-bound access.** The worker role inserts and follows only its own run's jobs, for the
   run's own pool and company (RLS `WITH CHECK` against `agent_runs`), and can never write a
   result (column grants). A run has at most one open job (partial unique index); a re-dispatch
   after a platform worker restart cancels the previous open job first.
3. **HTTPS endpoints, pool token only** (public, no tenant context):
   - `POST /v1/worker-pools/jobs/lease` `{version, waitSeconds?}` leases the oldest open job of
     the token's own pool (`FOR UPDATE SKIP LOCKED`), long-polling up to 20 s with 500 ms
     database polls; `204` when none. A lease lasts 60 s and gets a fresh `leaseId`.
   - `POST /v1/worker-pools/jobs/{id}/renew` `{leaseId}` extends the lease by 60 s.
   - `POST /v1/worker-pools/jobs/{id}/result` `{leaseId, result}` and `/fail`
     `{leaseId, errorType, message, retryable}` answer exactly once.
     Each calls one flag-gated definer function (ADR-0025, flag `pool-jobs`):
     `auth.worker_pool_lease` and `auth.worker_pool_job_report`. They match the token digest to an
     active pool and only ever read or update rows of that pool (and tenant). Unknown, malformed
     and revoked tokens are one uniform 401. Another pool's or tenant's job is 404. A cancelled job,
     a repeated answer, and an answer under a lost, foreign or expired lease are 409. `errorType`
     is one of a fixed list; anything else is reported as `PoolJobFailed`.
4. **Leases and expiry.** A job whose lease ran out is leased again; a job is leased at most 3
   times. When the third lease runs out, the job becomes `expired` (by the next lease call of that
   pool or by the waiting platform activity, whichever comes first), and the step fails visibly:
   the run ends `failed` with
   `PoolJobExpired: the private worker pool leased the job 3 times without returning a result`.
5. **Pickup and offline.** Runs still fail fast at dispatch when the pool has not been seen for
   120 s (ADR-0035 decision 3). A job no worker of the pool leases within 2 minutes fails the run
   with `PoolOffline: pool_offline: …` (replaces Temporal's schedule-to-start timeout). Leasing
   also refreshes the pool's `last_seen_at`; the heartbeat endpoint stays.
6. **Cancellation.** Cancelling a run marks its open job `cancelled` in the same transaction: no
   pool leases it any more and a late answer is 409. A cancelled workflow, a revoked pool or any
   other exit of the waiting activity also cancels the open job. A pool's renewal that answers
   409 aborts the job's work on the pool.
7. **Retries.** A failure the pool reports as `retryable` (for example a transient provider
   error) may be dispatched again by the platform's Temporal retry policy as a new job; everything
   else (`PoolInputInvalid`, `PoolTenantMismatch`, `SecretUnavailable`, `RepositoryNotReady`,
   expiry, pickup timeout, cancellation, revocation) fails the step.
8. **Size caps.** Job input is capped at 1 MB serialized (platform side, `PoolJobTooLarge`), and
   result bodies at 1 MB (`413 payload_too_large`, the API's JSON body limit); the table carries a
   backstop check.
9. **The private worker** (`apps/worker/src/private-main.ts`) is an HTTPS poll loop
   (`pool-client.ts`): `POOL_CONCURRENCY` (default 4) lease loops, each working one job and
   renewing its lease every 20 s, never following redirects with the token. It has no Temporal
   client and no Temporal settings, and still refuses database URLs and the envelope key, plain
   http to a non-loopback API outside development/test (unset `NODE_ENV` counts as production),
   and the test-only scripted model outside `NODE_ENV=test`. It keeps its own secrets (model
   endpoint keys, repository tokens). A rejected token (401) stops every loop and the process.
   The Temporal mTLS requirement for private workers is removed; the API and the platform worker
   keep their optional Temporal TLS settings (ADR-0035 decision 11).
10. **Rate limits.** Every pool request first consumes the per-address bucket
    (`POOL_HEARTBEAT_IP_LIMIT_PER_MIN`, shared by heartbeat and job endpoints). A lease also
    consumes a per-pool bucket (`POOL_HEARTBEAT_LIMIT_PER_MIN`, a separate key from heartbeats)
    once the token matched and before anything is leased, so a refused request never strands a
    leased job. Renew, result and fail need a live lease of the pool, so they are bounded by
    leases.
11. **`WORKER_POOLS_ENABLED`** stays an operator switch with the same default (on only when the
    raw `NODE_ENV` is `development` or `test`; unset means production and off). The job endpoints
    answer 409 when it is off. It is no longer a release blocker: nothing about the pool's access
    depends on infrastructure outside this product.

## Amendment: hardening (migration 0038)

12. **Seen without a write per poll.** The lease endpoint records the pool as seen once per
    request (`auth.worker_pool_heartbeat`); during the long-poll `auth.worker_pool_lease`
    rewrites `last_seen_at` at most once per 5 s (or when the reported version changes).
13. **Worker grants.** The run-bound worker no longer holds UPDATE on `pool_jobs.lease_id` and
    `pool_jobs.retryable`: only the pool-token definers set a lease or the pool's retry verdict.
14. **Client response cap.** The private worker reads control-plane answers up to 2 MB
    (`POOL_MAX_RESPONSE_BYTES`; Content-Length checked first, then while streaming) and refuses
    larger ones without buffering them.
15. **Graceful stop.** SIGTERM/SIGINT stop leasing at once; in-flight jobs get 5 s
    (`POOL_DRAIN_MS`) to finish and answer, then they are abandoned (their leases expire and the
    jobs are leased again). A loop waiting in its error back-off wakes at once. A second signal
    abandons in-flight jobs and exits immediately. A rejected token still stops everything at once.
16. **Execution is at least once.** A job may run more than once on a pool: a lease that expires
    while a slow worker still works is leased again; a `retryable` failure, and an activity
    retried after a platform worker restart, dispatch the step again as a new job. A publication
    may therefore be attempted twice; the publish path finds an existing pull request for the
    branch rather than opening a second one. Reusing a completed job of the same
    `(run_id, seq, kind)` was considered and rejected: the workflow deliberately re-dispatches the
    same step after a completed-but-unusable answer (a lost working copy is rebuilt, then
    published again), which reuse would turn into a loop.
17. **No audit or Idempotency-Key on the job endpoints (deliberate).** Lease, renew, result and
    fail are machine protocol calls bounded by the lease: a repeated answer is 409, never applied
    twice, and the run's own events (written by the platform worker after re-validation) are the
    record of what happened. Writing an audit event per poll would bury the audit trail.
18. **Plain http to a loopback API is allowed in production**, so a private worker can sit behind
    a local TLS-terminating sidecar or tunnel (the loopback hop never leaves the host); any other
    http URL is refused outside development/test.
19. **Pickup timeout** is a platform worker option (`poolPickupSeconds`, default 120 s); tests use
    3 s to prove a run whose pool stops leasing mid-run fails with `pool_offline` and its open job
    is cancelled.

## Amendment: members only cancel (migration 0041)

20. **Member updates end as `cancelled`.** 0030 gave `app_runtime` one `FOR ALL` policy with
    `UPDATE (status, lease_expires_at, finished_at)`, so a future member-context bug could
    re-queue a leased job or forge a lease expiry. 0041 splits it: members read metadata as
    before, and an update must start from an open job (`queued` or `leased`) and end as
    `cancelled`. Run cancellation is the only member writer and is unchanged. Test:
    `tests/migrations/pool-jobs.test.ts` ("members may only cancel an open job").

## Why this is safe where the Temporal transport was not

The pool's only credential is its token, and the token reaches only the definer functions, whose
queries are pinned to the matched pool's id and tenant. There is no shared queue a pool could
poll. The blast radius of a stolen pool token is that pool's own jobs: the inputs the platform
chose to send it (as before) and the ability to answer them, and every answer is re-validated
before it is persisted.

## Alternatives considered

- **Keep Temporal and add an authorizer and per-pool mTLS** (ADR-0035's prerequisites): correct,
  but needs a custom Temporal server build or a managed offering, certificate issuance and
  revocation tied to pools. It is outside this product's control and would stay a release
  blocker.
- **LISTEN/NOTIFY for the long-poll:** lower latency, but needs a dedicated connection per waiting
  request outside the transaction-local tenant model; 500 ms polls are simple and bounded.
- **A result endpoint that writes run events directly:** would bypass the workflow's ordered
  sequence slots and re-validation; the waiting activity keeps the existing record path.

## Trade-offs and costs

- One database round trip per 500 ms per waiting pool step on the platform, and per waiting lease
  request on the API.
- Inputs and results are stored in `pool_jobs` (members read only metadata; the run-bound worker
  reads its own run's). They are not deleted (the table is append/transition only, like the run's
  events).
- Rate limiter memory is per API instance (as before).

## Known limitations

- The 60 s lease expiry is not exercised in real time by tests (it is simulated by moving
  `lease_expires_at`); the pickup path runs in real time with a 3 s pickup timeout (decision 19).
- In-flight runs across this deploy: the workflow's activity calls changed; drain the queue before
  deploying (as for ADR-0034/0035).
- No web UI for pools yet; they are managed through the API.
- The compose profile mounts no Docker socket, so `run_tests` and publication need the private
  worker to run directly on a host with Docker.

## Verification (tests that prove it)

- `tests/migrations/pool-jobs.test.ts`: worker inserts only for its own run/pool/company, one open
  job per run, no result writes; members read metadata only, other tenants nothing, the definer
  flag set by a caller opens nothing; lease only the token's own pool; report only under its own
  unexpired lease and only once; three leases then `expired`; cancelled jobs are never leased and
  refuse results; a revoked token leases and reports nothing.
- `tests/integration/private-pool.test.ts`: the separately started private worker process with no
  database and no Temporal settings completes a run (scripted model) and, when Ollama runs, with
  `qwen3:4b`; HTTP-driven pool: other pool and other tenant 404, foreign lease 409, duplicate
  result 409, strict bodies 400, renew, a reported failure fails the step visibly; result over
  1 MB 413; lease expiry re-leased then the step fails after the third lease; cancelling a run
  cancels its job (nothing to lease, late result 409); long-poll; malformed results re-validated;
  revocation mid-step and just before recording; revoked token 401 on lease and the process stops;
  flag off 409; per-address and per-pool limits on heartbeat and lease.
- `apps/worker/src/pool.test.ts`: configuration (no Temporal, https outside development/test,
  test model only in tests), job-kind mapping, tenant mismatch and malformed input refused.

## Re-evaluation trigger

- Pools needing to serve more than one company, or autoscaled pool fleets needing fair scheduling
  across pools.
- Job volume where 500 ms polling costs matter (move to LISTEN/NOTIFY).
