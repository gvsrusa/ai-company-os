# ADR-0129: Match private pool jobs to the worker that takes the lease

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api (runtime), database, worker, web
- **Amends:** ADR-0046 (pool job lease), ADR-0119 (output allowance on pools), ADR-0123 (known
  private worker versions)
- **Requirements:** RUN-012, RUN-013, NFR-004

## Context

ADR-0123 judged a pool by the version its last heartbeat reported. During a rolling upgrade one
compatible heartbeat could be followed by an older worker taking the model-step job: the run
failed before its first model call (`pool_worker_outdated`, ADR-0119). Conversely an old
worker's heartbeat blocked starts while a compatible worker of the same pool was connected. The
lease endpoint already receives the polling worker's version.

## Decision

- **Claim.** `auth.worker_pool_lease(token, version, version_status)` (migration 0116; the
  two-argument function is dropped). The API passes its verdict on the polling worker's version
  from the existing domain policy (`poolWorkerVersionStatus`: `compatible`, `outdated`,
  `unknown`; anything else leases nothing). Inside the same atomic claim (`FOR UPDATE SKIP
LOCKED`) a worker whose version is a known-old release does not select a model step that
  carries the output allowance (`kind = 'model_step' AND input ? 'maxOutputTokens'`); it takes
  the next job it can do. A skipped job is not leased, so it uses no attempt and no model call.
  An unrecognized version (`unknown`) still leases it: the platform cannot judge it, and the
  worker-side refusal of ADR-0119 decides as before. The run deadline trigger (0079), the three
  lease limit and the pickup window are unchanged.
- **Passed over.** When a known-old worker skips such a job the claim records
  `pool_jobs.passed_over_at`/`passed_over_version` (at most every 5 seconds per job, never past
  the job's deadline). Members read both columns. When no worker takes the job within the
  pickup window, the platform activity fails the run as `PoolWorkerOutdated:
pool_worker_outdated: …` naming the version that passed it over (instead of `PoolOffline`).
  The job is cancelled with its run and the pool's zero hold (ADR-0069) is never settled.
- **Versions seen.** `worker_pool_versions` (tenant, company, pool, version, first/last seen;
  composite FK to `worker_pools`, ENABLE+FORCE RLS, members SELECT only, written only by the
  pool-token definers through `worker_pool_version_seen`, at most every 5 seconds per version,
  at most 20 versions per pool). Readiness and the pool list judge every version seen within the
  online window (120 s), not one heartbeat: `compatible` when any is compatible (model steps go
  only to such a worker), `outdated` when every one is a known-old release (blocking, as
  before), `unknown` otherwise. A compatible pool with an old worker online gets the new
  non-blocking reason `pool_worker_versions_mixed`. An offline pool falls back to its last
  heartbeat.
- **Founder view.** `WorkerPool` adds `onlineVersions` and `waitingJobs` (open model steps
  passed over within the online window, at most 20, with run, kind, queued and passed-over
  times and version). The worker-pools page lists every online version (old ones marked
  "Upgrade needed"), a per-pool count of waiting model steps, and a "Waiting for a compatible
  worker" table linking each run.
- The required release is the domain constant `PRIVATE_WORKER_REQUIRED`; raising it (as
  ADR-0127 does) makes older releases pass over these steps too.

## Consequences

- A rolling upgrade no longer fails runs whose model step an old worker would have taken, as
  long as one compatible worker polls; older workers keep taking the other jobs.
- With only old workers, a model step waits without retry churn, attempts or charge and the
  run fails after the pickup window (or at its deadline) naming the old version.
- Only the output allowance is matched; other capability differences still rely on the
  worker-side refusal. Version strings are self-reported by a holder of the pool token and are
  used only to withhold work, never to grant it.
- The API's lease call needs migration 0116 to be applied.

## Tests

`integration/pool-lease-version.api.test.ts` (claim with old and compatible workers, concurrent
polls, unknown versions, deadline, cancellation, revocation, readiness over versions seen,
version bound, RLS/privileges, a full run on a rolling-upgrade pool, a run with only old
workers), `integration/pool-worker-version.api.test.ts` (updated), `migrations/pool-jobs.test.ts`.
