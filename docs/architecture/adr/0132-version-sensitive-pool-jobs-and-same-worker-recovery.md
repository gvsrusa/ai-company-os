# ADR-0132: Match every version-sensitive pool job at lease time, and recover a lost working copy on the worker that uses it

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** database, api (runtime), worker, web
- **Amends:** ADR-0046 (pool job lease), ADR-0127 (working copy from durable records), ADR-0129
  (match private pool jobs to the leasing worker)
- **Requirements:** RUN-012, RUN-013, NFR-004

## Context

ADR-0129 matched only model steps that carry the output allowance. During a rolling upgrade a
0.3.x worker could still take a `workspace_tool` or `run_tests` job carrying `workspaceState`, or a
`publish` carrying `files` (ADR-0127), refuse it with its strict input and fail the run while a
0.4.x worker was polling. The pickup-timeout message always spoke of a model's output allowance,
even for a publication.

Separately, two compatible workers sharing one pool token can have separate disks. When worker A
reported a working copy `lost`, the workflow dispatched a `prepare_workspace` job and then the
tool again as a second job: worker B could take the rebuild and A the retried tool, which was lost
again. Version matching cannot prevent that.

## Decision

- **One predicate.** Migration 0119 adds `pool_jobs.needs text[]` (generated, stored) from the
  job's kind and input: `output_allowance` (model_step + `maxOutputTokens`), `workspace_state`
  (workspace_tool/run_tests + `workspaceState`), `publish_files` (publish + `files`),
  `workspace_recovery` (workspace_tool/run_tests + `recovery`, below) and `read_window`
  (workspace_tool + `readWindow`, ADR-0136). `pool_jobs.operation` (generated) names what the job
  does (the workspace tool, or the kind). Members read both columns, never the input.
- **Claim.** `auth.worker_pool_lease(token, version, status, lacks text[] DEFAULT NULL)`. The API
  passes the features the polling worker's version lacks (domain `poolWorkerLacks`, from
  `POOL_JOB_FEATURE_RELEASES`: 0.3.0 for the output allowance, 0.4.0 for the committed state and
  clean-copy publication, 0.5.0 for recovery and bounded reads). The passed-over update and the
  atomic `FOR UPDATE SKIP LOCKED` claim both use `needs && lacks`. A pass-over uses no attempt.
  Legacy jobs need nothing and go to any worker. An unrecognized version lacks nothing (ADR-0129:
  the worker's strict parser decides, and stays the final check everywhere). Called without
  `lacks` (an API from before 0119), a known-old worker lacks every feature. The deadline and
  three-lease limit are unchanged. A 0.3.x worker now takes model steps with an allowance, which
  it can enforce. The platform's required release (`PRIVATE_WORKER_REQUIRED`, readiness) stays
  0.4.0.
- **Waiting operation.** `PoolWaitingJob` adds `operation` and `requiredVersion`. The pool page
  names the waiting operation and the release it needs. The pickup-timeout failure
  (`poolPickupFailure`) names the operation, the needed release, the version that passed it over
  and why. Only a model step mentions a model call or an output allowance.
- **Same-worker recovery.** When a pool answers `lost` for a workspace read, write, listing or
  test run, the workflow (patch `pool-same-worker-recovery-v1`, so earlier histories replay as
  recorded) calls `poolRecoveryPlan`. That activity checks the run is not cancelled and the pool is
  usable. It re-applies the tool authorization against the stored grants and the committed tool
  effect of that sequence number, and requires the delegate's `workspaceState` to be the committed
  state. It reads the pinned base and archive digest from `WORKSPACE_PREPARED` and the verified
  recorded writes. A corrupt or missing artifact fails here (`WorkspaceRecordInvalid`) and nothing
  is dispatched. The result is one job: the same operation plus `recovery { baseSha,
  tarballSha256, writes, operation: { seq } }`. The pool worker (0.5.0) rebuilds the copy in its
  own workspace root, from a cached or downloaded archive whose digest must match, and runs the
  operation only when the rebuilt copy holds exactly `workspaceState`. Otherwise it reports
  `RepositoryNotReady` and leaves the copy untrusted. A job creation passes the run fence (0079).
  A late answer after cancellation or a lost lease is refused (409). The result is recorded once,
  by `poolToolRecord`, at the call's sequence numbers. A second `lost` is a failed result, so
  recovery is bounded to one job per call. If no worker that can recover is online
  (`worker_pool_versions`, now readable by the run-bound worker for its own run's pool), or the
  records exceed one job (1 MB), the previous prepare-then-retry path is used.
- `PoolDeps.workspaceRoot` lets a worker keep its copies under its own root (two workers on one
  host can be tested with separate disks).

## Consequences

- An upgrade no longer fails runs whose coding jobs an old worker would have taken, as long as a
  capable worker polls. With only old workers, the job waits without attempts. The run then fails
  after the pickup window, naming the operation, and nothing ran: no test, branch, pull request or
  publication evidence.
- A lost copy on a multi-disk pool is rebuilt and used in the same lease. A worker killed between
  rebuilding and answering loses its lease, and the next lease rebuilds on its own disk.
- Publication is not part of recovery: with `files` it already runs from a clean copy (ADR-0127).
- `pool_job_guard` compares the stored columns by name, because generated columns are not
  computed in a BEFORE trigger.

## Tests

`integration/pool-lease-version.api.test.ts` covers all three kinds with a legacy job and an
allowance step behind them, 0.3.x/0.4.x races, recovery waiting for 0.5.0, unknown versions, an
expired lease through the attempt limit, a cancelled run, another pool's token and the lease
argument contract. `integration/pool-same-worker-recovery.api.test.ts` covers two workers on one
token with separate roots and alternating pollers (the recovered read and test see the last
write), a recovering worker killed before submitting, a corrupt artifact, a cancelled run, an
expired lease, and only a 0.3.x worker. Also `apps/worker/src/pool-working-copy.test.ts`,
`apps/worker/src/pool-wait.test.ts` and `packages/domain/src/pools.test.ts`.
