# ADR-0162: Show what is known after a private lease ends, and find failed runs by cause

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** database, api, worker (private pool client), contracts, web
- **Amends:** ADR-0046 (private pools over HTTPS job leases), ADR-0146 (run finder), ADR-0149
  (paged run evidence), ADR-0155 (private worker stops at its last confirmed lease deadline)
- **Requirements:** RUN-012, RUN-005 (execution trace), NFR-002 (tenant isolation)

## Context

1. ADR-0155 stops a disconnected private worker locally, but left an operator gap: the
   platform's last granted deadline, whether the worker acknowledged stopping, and which provider
   writes it had sent were only in the worker's own logs. A founder could not tell from the
   inspector whether anyone needs to look at GitHub after a lost publication lease.
2. The Runs finder (ADR-0146) filters by task text, state and project. To tell repeated tool
   refusals, incomplete model answers and token overruns apart, a founder had to open each failed
   run.

## Decision

### Lease history (migration 0145)

- `pool_job_attempts`: one row per lease of a pool job (`attempt` 1–3, its `lease_id`), written
  only by an `AFTER INSERT OR UPDATE` trigger on `pool_jobs` (`pool_job_attempt_record`, security
  definer, its own `app.definer` value, the caller's restored). Every path that leases, renews,
  answers, re-queues, expires or cancels a job is recorded without redefining the lease and
  report definer functions. `granted_until` is the platform's last granted deadline (only moves
  forward), `renewals` the renewals it granted, `ended_as` `completed` / `failed` / `cancelled` /
  `lease_ran_out`. Open leases at migration time are backfilled; earlier ones have no history
  (`historyComplete: false`).
- `pool_job_stop_reports`: the worker's own account, append-only (`immutable_row`), at most one
  per attempt (primary key `(tenant_id, job_id, attempt)`; a repeat is ignored). Columns: reason
  (`lease_expired`, `renewal_refused`), `confirmed_until` (the last expiry the worker validated),
  `mutations` (provider writes sent, each with whether it was acknowledged), worker version,
  `lease_held_at_receipt`, `received_at`.
- Both tables: ENABLE + FORCE RLS; members read (`auth.current_tenant_id()` and
  `auth.is_active_member()`); only the trigger and the definer write. Composite
  `(tenant_id, job_id)` / `(tenant_id, job_id, attempt)` / `(tenant_id, job_id, lease_id)` FKs.

### Stop reports

- `POST /v1/worker-pools/jobs/:jobId/stopped` (pool token, `WorkerPoolJobStopped` strict →
  `WorkerPoolJobStopRecorded` `{ outcome: recorded | duplicate }`) through
  `auth.worker_pool_job_stopped`: accepted for one of the token's own pool's attempts named by
  its lease id, whenever it arrives, also after the lease ran out or another attempt answered.
  It never touches `pool_jobs` or the attempt row, so it cannot extend a lease or carry a result.
  Another pool's job or an unknown lease id is 404, a bad token 401, a malformed body 400.
- The pool client (`pool-client.ts`) sends one when its claim ends by its confirmed deadline or a
  refused renewal (never after it answered), with the last expiry it confirmed and the provider
  writes the job's signal tracked (`lease-mutations.ts`; `poolPublish` registers its list). It is
  delivered in the background and retried with backoff (5 s doubling to 60 s, for an hour) until
  recorded or refused, so a partitioned worker reports once it reconnects. The endpoint is new;
  an older platform answers 404 and the worker stops retrying, so no version gate is needed and
  the private worker version is unchanged.

### Run inspector lease timeline

- `GET /v1/agent-runs/:runId/lease-attempts` (`run.read`, `RunLeaseAttempts`): the run's pool
  jobs whose leases need explaining (more than one attempt, a lease that ran out, a worker
  report; at most 50, `jobCount` and `truncated`). Each attempt keeps the platform's
  `grantedUntil` / `renewalsGranted` apart from `workerStop`; `lease` is `held`, `completed`,
  `failed`, `cancelled` or `ran_out` (an open attempt follows the job's own lease); `stop` is
  `reported`, `unconfirmed` (ran out, no report: **Worker stop unconfirmed**) or
  `not_applicable`.
- For a publish job, `publication` is the first `PR_OPENED` / `PUBLICATION_CONFLICT` event at or
  after the job's sequence and before the run's next publish job (with its inspector place).
  `externalEffect`: `verified` (a pull request whose tree was checked), `conflict`, or
  `unverified` (an attempt ended without an answer and nothing verified was recorded: inspect
  GitHub). A worker saying it sent nothing never resolves it.
- Web: "Private worker leases" section on the run page for pool runs (separate component
  `run-lease-attempts.tsx`), phone layout folds the platform column into the attempt cell.

### Stopped because (run finder)

- `RunSearchQuery.cause` (`incompleteAnswer`, `repeatedRefusal`, `tokenLimit`, `jobTooLarge`,
  `unavailable`), alone or with text, state and project. A failed run is classified from its
  terminal event (the latest, as the inspector reads it) by the structured fields only:
  `repeatedRefusal` (object), `tokenLimit` (number), `jobTooLarge` (object), `incompleteAnswer`
  (string); a failure whose terminal event is not `RUN_FAILED` / `BUDGET_EXHAUSTED`, carries none
  of them (free text only) or is missing is `unavailable`. Other states have no cause, so a
  cancelled run with earlier tool failures is never listed under one.
- The cause is in the same WHERE as the other filters, before the keyset and LIMIT; the cursor
  scope adds the cause (earlier cursors without a cause stay valid). Each failed result carries
  `run.stoppedBecause` with the terminal event's inspector place and, for a repeated refusal, the
  cited calls (at most 10; a sequence the run never recorded has a null place). Only titles,
  states and structured terminal fields are read; no workflow or provider call.
- Web: palette Runs mode "Stopped because" filter; a failed result opens at its terminal event
  (a repeated refusal at "Why it stopped", which links each cited call) and names the cause.

## Consequences

- An operator sees, per attempt, what the platform granted, what the worker last confirmed (a
  renewal answer lost in transit shows as a later platform grant), what it says it sent, and
  whether the next worker's verified pull request settles it.
- A worker's report is diagnostic only: a customer-controlled host can still say anything. It is
  labelled as the worker's, and only the platform's verified publication event resolves the
  effect.
- Leases that ended before migration 0145 have no attempt rows.

## Verification

- `tests/integration/pool-lease-attempts.api.test.ts` (real API, PostgreSQL, Keycloak): a renewal
  granted but never confirmed, the platform lease running out (unconfirmed), attempt 2
  answering, the old report delivered twice after recovery (one row, job and attempts unchanged,
  old lease still 409), verified publication; a worker that never reconnects; a report while the
  lease is held; immutability and member-role write refusal; another pool, unknown lease, bad
  token, malformed body; auditor reads, another tenant 404.
- `tests/integration/pool-lease-attempts-recovery.api.test.ts` (adds Temporal, platform worker,
  Docker, two real pool clients): renewal answers lost then a partition between branch and pull
  request creation, and a lost pull request acknowledgement; the late report arrives after
  recovery once, is delivered again as a duplicate, and the next worker's verified pull request
  settles the effect with one pull request.
- `apps/worker/src/pool-client.test.ts`: the report names the last confirmed expiry; retried
  while partitioned and delivered once on reconnection; refused reports are not retried; an
  answered job sends none.
- `tests/integration/run-stop-cause-search.api.test.ts`: identically titled runs stopping for
  each cause, a cancelled run with earlier tool failures, free-text and missing terminal events;
  inspector places of the terminal event and cited calls past one page; filters combined before
  paging; stable paging across equal timestamps; cursor refused after the cause or reader
  changes; tenant isolation; no workflow or provider call.
