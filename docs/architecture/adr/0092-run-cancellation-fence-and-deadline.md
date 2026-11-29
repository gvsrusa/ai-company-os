# ADR-0092: Task-run cancellation that sticks, and one run deadline before every effect

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, database, worker, contracts, web
- **Amends:** ADR-0065 (durable run dispatch), ADR-0069 (model-spend ledger), ADR-0046 (pool
  jobs), ADR-0091 (the plan-cancellation fence this follows)
- **Requirements:** RUN-003, RUN-004, RUN-012, NFR-002
- **Decision maker:** founder (pre-approved implementation, 2026-11-28)

## Context

1. **Cancellation could be lost.** `POST /v1/agent-runs/{id}/cancel` committed
   `cancel_requested_at` and then asked Temporal to cancel the workflow. If the API stopped
   between those two steps, or Temporal was unavailable, an already-running workflow carried on:
   it could make the next model call, run tools and publish a pull request. The dispatch
   reconciler (ADR-0065) only recovers runs whose hand-off is still pending. A repeated request
   also overwrote the time, and a worker that finished late could still mark the task successful.
2. **The deadline was checked once per step.** The workflow compared elapsed time with
   `maxDurationSeconds` only at the top of a model step. A slow answer that arrived after the
   deadline could still lead straight to a batch of tool calls or a pull request. This matters
   for free models too: the founder's time limit also bounds repository work.

## Decision

### 1. The effect fence (migration 0079)

- Every effect of a task run is authorized in its own committed transaction by
  `run_effect_fence(tenant, run)`. The function takes the transaction lock
  `run_effect_lock(run)`, then refuses when cancellation was requested (`run_cancel_requested`),
  when the run already ended, or when `clock_timestamp()` is at or after the run's deadline
  (`run_deadline_passed`).
- The fence runs as a trigger on each kind of effect:
  - a model call: on `model_spend_reservations` insert, inside `auth.model_spend_reserve`. This
    covers hosted and pool calls, fallbacks and the month re-authorization;
  - a pool job: on `pool_jobs` insert;
  - a tool effect or a pull-request publication: on the new immutable table
    `run_effect_authorizations` (`kind` `tool` | `publication`, one row per run, kind and
    sequence number). The worker writes this row before `runTool`, `publishChanges` and
    `poolPublishPlan` do anything. A retry of the same effect finds its row and may finish.
- Cancellation takes the same lock first. The order is lock, run row, cancellation record, pool
  jobs. A pool-job replacement also takes the lock first, so the two cannot deadlock. Whichever
  commits first decides:
  - **An effect authorized first** may finish. It keeps its events, its output and its ledger
    charge: a call is settled from its usage, or stays an unresolved hold.
  - **A cancellation committed first** refuses the next effect, including the fallback route.
    No outbound request is made.
- The worker turns a refusal into a non-retryable `RunCancelRequested` or `RunDeadlinePassed`
  failure. The ledger counts it as "not sent". The workflow maps it to `cancelled` or
  `budget_exhausted`, whether or not Temporal delivered the cancellation.

### 2. Cancellation (migration 0079)

- `agent_runs.cancel_requested_by` is new. The request (`cancel_requested_at`, `by`) is written
  once, only while the run is queued or running, and never changes afterwards (trigger). A
  repeated request returns 202 with the original actor and time, and writes no second audit
  event. A request on an ended run is 409. Another tenant's run and a non-member get 404. A role
  without `run.start` (auditor) gets 403.
- A run whose cancellation was requested can never become `succeeded` (trigger). `finishRun`
  locks the run row. When a cancellation is on record, it records `cancelled` whatever the
  worker reports, with the reached outcome in the reason. So a late worker cannot send the task
  to review.
- The task moves (to ready, review or failed) only while the run still owns it. Ownership means
  the task's latest move into running was made for this run. The worker cannot read other
  transitions, so this is answered by the narrow definer `auth.current_run_owns_task()`.
- `run_cancellations` is the durable delivery to the run's own workflow `agent-run-<id>`. It is
  written in the cancelling transaction. The after-commit delivery settles it `delivered` once
  Temporal accepts the cancel request (Temporal keeps the request in the history). It settles
  `run_ended` when the run stopped first, and `workflow_closed` when the workflow is gone (an
  ended workflow without an outcome is ADR-0093's). Anything else leaves it pending with a
  backoff (15 s doubling, at most 5 min). While the run's own dispatch is still pending, the
  dispatch delivers the cancellation (ADR-0065), so the record waits.
- `RunCancelReconciler` (every 15 s, in every API process) leases overdue records through
  `auth.claim_pending_run_cancellations` (FOR UPDATE SKIP LOCKED, 60 s lease). As the tenant's
  service principal it runs the same delivery until the outcome is known. A recovered delivery
  is audited `agent_run.cancel_recovered`. RLS: current tenant and active member. The record is
  inserted only by the requester and must match the run's recorded request.
- `AgentRun` gains `cancelRequestedBy`, `cancelDelivery` (`pending`, `delivered`, `run_ended`,
  `workflow_closed`) and `deadlineAt`. The run page shows "Cancellation requested" as soon as
  the request commits. While delivery is pending, it says the execution service has not
  confirmed yet and that the request is retried.

### 3. One absolute deadline (migration 0079)

- `agent_runs.deadline_at = started_at + limits.maxDurationSeconds`. The database sets it when
  the run starts and never changes it. It is backfilled for started runs. `startRun` returns it,
  so it is recorded in the workflow history: replay, activity retries and backoff all use the
  same deadline.
- The workflow checks it before each model step (as before), and now also after each model
  answer, before publication and before every tool of a batch. The pool backoff between
  attempts is not waited out when it would end at or after the deadline. Any failure once the
  deadline passed ends the run `budget_exhausted` with `duration limit of Ns reached`. The
  usage of the step that crossed it is kept.
- The model activity refuses a retry after the deadline before recording a request. It bounds
  each call's timeout by the time left, and it does not fall back once the deadline passed. The
  database fence is the authority behind all of these checks.
- `pool_jobs.deadline_at` is copied from the run when the job is created. A lease or a renewal
  never runs past it. A pickup or renewal at or after the deadline expires the job
  (`RunDeadlinePassed`) instead of handing it out, so a late pickup does no work. Past the
  deadline, the platform worker expires an open job whose lease ran out, instead of offering it
  again.
- The new checks are gated by the workflow patch `run-deadline-and-cancel-fence-v1`. Workflows
  started before it replay exactly as recorded.

## Consequences

- An API crash or a Temporal outage after the commit cannot let a run continue past its next
  effect. Exactly one cancellation and one task transition are recorded.
- An effect is either authorized before the cancellation or deadline, and finishes with its
  evidence and charge, or it never starts. No outbound request is made after the cancellation or
  the deadline. A call in flight at the deadline is cut off by its bounded timeout. It stays an
  unresolved hold, or is settled when its answer arrives.
- Read-only tools also take one authorization row each. This is one small committed transaction
  per tool call.
- A pool result reported after the deadline is refused (its lease ended). Its usage stays an
  unresolved hold, not a measured cost.
- An ended task run whose workflow vanished is left to the outcome reconciler (ADR-0093).
  Cancellation delivery never ends a run itself.
