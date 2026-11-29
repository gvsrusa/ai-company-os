# ADR-0123: Recover a lost baseline check, freshness only from a read head, and known private worker versions before a run

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api (engineering, runtime), web
- **Amends:** ADR-0118 (baseline checks), ADR-0119 (output allowance on pools), ADR-0046 (pool
  heartbeat), RUN-013 readiness
- **Requirements:** LIF-003, RUN-012, RUN-013, NFR-004

## Context

1. The setup panel polls a queued or running baseline check and hides "Test again" while it is
   open. The API failed an open check past its deadline only when someone requested another
   check, which the panel never offered while the check looked open. A lost worker stranded the
   founder.
2. When the provider's head could not be read (GitHub unreachable, the connection gone), the
   selection had `headSha: null` and still marked a completed check `current`, because
   "head moved" was only computed when the head was known.
3. A private pool can be online while the worker that reports for it is a release older than
   ADR-0119 (it refuses the output allowance). The founder only learned that after a run was
   created and its first model-step job failed with `pool_worker_outdated`.

## Decision

### Lost baseline checks (no migration)

- The selection (`GET /v1/tasks/{taskId}/baseline-check`) adds `overdue`: the latest check is
  queued or running and `deadline_at <= now()` by the database's clock (never the API's).
- `POST /v1/tasks/{taskId}/baseline-checks/{checkId}/recover` (`run.start`, If-Match: the
  profile version shown, body `{ agentId }` strict) recovers exactly that check, in one
  transaction: the profile is re-read under a share lock (412 if it changed), then a conditional
  `UPDATE … SET status = 'failed' WHERE id = :checkId AND status IN ('queued','running') AND
  deadline_at <= now() RETURNING`, then the replacement is inserted for the current selection
  (the insert policy re-checks the caller's role), audited as
  `repository.baseline_check_recovered` (outbox `RepositoryBaselineCheckRecovered`) plus the usual
  `repository.baseline_check_requested`, and dispatched. It answers `202 { expired, replacement }`.
- One winner. The worker's completion (`… WHERE status = 'running'`), another recovery and a plain
  request (which still fails overdue open checks) all write the same row; Postgres serializes them
  and re-evaluates each condition after the first commits. A loser changes nothing:
  `409 baseline_check_already_finished` when the check ended (its result is kept), `409
  baseline_check_in_progress` before the deadline. A check of another repository or execution
  environment than the selection's, or of another tenant, is 404; auditors are 403 and still see
  the history.
- The provider head is pinned before the transaction (as for a request); if it cannot be read,
  nothing changes (503 `not_ready`) and the check stays recoverable.
- The panel shows "Deadline passed" with when, stops polling, and offers "Mark it failed and test
  again" to those who may request checks.

### Freshness

- The selection adds `freshness: current | stale | unverified | null` and `current` is
  `freshness === 'current'`. `current` requires a successful head read equal to the tested
  commit, and the same profile and runner image. With profile and image matching but no head,
  it is `unverified` and the panel says "Current branch revision could not be verified." next to
  the last result and its tested SHA. A known difference is `stale`. Null when the latest check
  did not complete. The head is read whenever a request is possible or a completed check is to be
  judged (so a removed connection is also `unverified`).
- Outcome, freshness and pool availability stay separate: a failing suite on the unchanged head is
  a current observation.

### Known private worker versions

- Domain: `PRIVATE_WORKER_REQUIRED = aicos-private-worker/0.3.0` and
  `poolWorkerVersionStatus(version)`: `compatible`/`outdated` only for a recognized release
  (`aicos-private-worker/MAJOR.MINOR.PATCH`, optional pre-release or `+build`), compared
  numerically; a pre-release of the required version, any other string and no report are
  `unknown`.
- The run preview's `workerPool` adds `lastVersion`, `versionStatus` and `requiredVersion`; the
  pool list adds `versionStatus` per pool and `requiredWorkerVersion`.
- The shared start checks (`assessRun`, used by preview, start, run intents and setup) add
  `pool_worker_outdated` (blocking; `409 pool_worker_outdated` on start, before any run or
  reservation) for an active, online pool whose last heartbeat is a known older release, and
  `pool_worker_version_unknown` (not blocking) for an unrecognized one. A stale heartbeat is
  `pool_offline` and a revoked pool `pool_revoked`, not an outdated version. Coding setup treats
  `pool_worker_outdated` as an employee blocker.
- The heartbeat (and lease) already record the version through the authenticated definer
  function; it is an observation of the worker that sent it. During a rolling upgrade another
  worker may lease the job, so the job-time refusal (ADR-0119, `PoolWorkerOutdated`, zero model
  calls) stays authoritative.

## Consequences

- A lost worker no longer needs a second client or a database operator: the same panel recovers
  it, and racing clicks or a late result cannot both win.
- A check is never presented as current without a head comparison.
- A founder learns about an old private worker before a run exists. A compatible heartbeat clears
  the warning; an unrecognized fork or build is not blocked but is named.
- No schema change: the deadline, the API's fail permission (queued or past deadline) and the
  recorded version all existed (0105, 0016/0030).

## Verification

`tests/integration/baseline-recovery.api.test.ts` (real worker activity claimed then lost,
recovery and its refusals, racing recoveries with a late completion, GitHub down and restored at
the same and a different SHA, failing suite current), `tests/integration/pool-worker-version.api.test.ts`
(online old worker: preview and no run or reservation; numeric ordering; unknown build; stale and
revoked; compatible preview then an old worker taking the lease with zero model calls),
`packages/domain/src/pools.test.ts`.
