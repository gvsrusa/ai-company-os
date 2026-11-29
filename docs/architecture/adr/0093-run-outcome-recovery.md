# ADR-0093: Recover a task run whose workflow ended without recording an outcome

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, database, worker, contracts, web
- **Amends:** ADR-0065 (durable run dispatch), ADR-0069 (model-spend ledger)
- **Requirements:** RUN-004, RUN-005, OPS-002, NFR-002
- **Decision maker:** founder (pre-approved implementation, 2026-11-28)

## Context

The API starts `agent-run-<id>` with an execution timeout of the run's duration limit plus ten
minutes. The worker's `finishRun` activity normally writes the terminal run event and moves the
task out of Running. If Temporal ends the workflow before that write succeeds (the execution
timeout, an operator's `terminate`, a workflow task failure), the dispatch record is already
settled as `started` (ADR-0065), so nothing ever looks at the run again: the founder sees a
task running forever, and the one-live-run-per-task rule blocks a retry. Planning already
separates dispatch recovery from outcome recovery (ADR-0062); task runs did not.

## Decision

### 1. The outcome reconciler

`RunOutcomeReconciler` runs in every API process (every 60 s, leased claims). The exact flow
for one run:

1. **Claim.** `auth.claim_overdue_run_outcomes(limit, lease, firstCheckAfter)` (definer, ids
   only) leases live runs (`queued`/`running`) whose dispatch is `started` and was settled at
   least `firstCheckAfter` ago (300 s), and that have no check yet or whose next check is due
   and unleased. The lease is the `run_outcome_checks` row itself (insert or conditional update,
   so concurrent passes never claim the same run twice).
2. **Re-read** the run as the tenant's service principal. If it has ended meanwhile, the check
   is `closed` and nothing else happens.
3. **Describe** the workflow `agent-run-<id>` (bounded to 10 s):
   - `RUNNING` → the check is `watching`; looked at again in 300 s. The run is not touched.
   - `TERMINATED`, `TIMED_OUT`, `FAILED`, `CANCELLED`, `COMPLETED` → recovery (step 4).
   - workflow not found (history expired or never there) → `unknown`, `NOT_FOUND`, looked at
     again hourly. The run stays open.
   - any other error or no answer (service unreachable) → `unknown`, `UNREACHABLE`, retried with
     backoff (60 s doubling, at most 30 min). The run stays open.
4. **Recover**, in one service-principal transaction:
   - `endRunOnce` (below): the run becomes `failed` / outcome `failed` with the observed reason
     (`… was terminated by the execution service at <closeTime> before the run recorded an
outcome …`). A `CANCELLED` workflow of a run whose cancellation was requested ends as
     `cancelled` instead, like the worker's own cancellation. Losing the write (the worker or
     another reconciler ended the run first) changes nothing else; the check reads `closed`.
   - Every model-spend hold of the run still `held` becomes `ambiguous`
     (`auth.model_spend_close_abandoned_run`, service principal only, ended runs only): it may
     have been sent, so its full amount stays counted until reconciled (ADR-0083), exactly as
     the worker's end-of-run close does. Unresolved positive holds are named in the reason and
     in the event (`unsettledCalls`, `unsettledMicros`).
   - A pool run's open job is cancelled (no pool leases it any more, ADR-0046).
   - One `RUN_FAILED` (or `RUN_CANCELLED`) event after the last recorded one, with
     `recovered: true`, the workflow status and the usage recorded so far.
   - The task moves `running → failed` (`→ ready` for a cancellation) only while the task is
     still `running` and no newer run of it exists, with a `service` transition naming the run.
     An old run whose task moved on, or acquired a newer run, ends without touching the task.
   - The check is `recovered`; audit `agent_run.outcome_recovered` (`service`) and the same
     outbox event as a normal end, `AgentRunFinished` (`recovered: true`).

Recovery never starts, signals, resets or replaces a workflow. Events, artifacts, pull requests
and the usage the worker already recorded per model step are kept (the API role cannot write
`usage`). The ordinary retry applies: the founder moves the failed task back to Ready and starts
a new run, which gets its own id and workflow.

### 2. One conditional terminal write

`endRunOnce(trx, runId, ending)` (`packages/database/src/run-terminal.ts`) is the only way a
dispatched run ends: `UPDATE agent_runs … WHERE id = $1 AND state IN ('queued','running')
RETURNING …`. The worker's `finishRun` and the reconciler both use it, and whoever gets no row
writes no event, transition, audit or outbox row. The row lock serialises them. As a backstop,
a trigger on `run_events` refuses a second terminal event (`RUN_COMPLETED`, `RUN_FAILED`,
`RUN_CANCELLED`, `BUDGET_EXHAUSTED`) for the same run under a per-run advisory lock. Existing
rows are not checked.

### 3. Visible state (migration 0080)

`run_outcome_checks` (ENABLE + FORCE RLS: members read; only the tenant's service principal
writes; composite FK to the run; scope immutable; `recovered` is final; never deleted):
`state` (`watching`, `unknown`, `recovered`, `closed`), `workflow_status`, `detail`, `checks`,
first/last check, next check, lease. `GET /v1/agent-runs/{runId}/outcome-check` (`run.read`,
404 before the first check and across tenants) returns it as `RunOutcomeCheck`. The run page
shows an unknown outcome (with the execution service's diagnostic as plain text, the number of
checks and the next check) and a recovered one; a watched run shows when the workflow was last
confirmed running.

## Consequences

- A run whose workflow ended without an outcome becomes retryable within one check interval
  after the first check delay, instead of never.
- An unreachable execution service or expired history never guesses: the run stays open and
  says so; an operator investigates (Temporal UI, history archive).
- A late worker finalization racing the reconciler produces one outcome and one terminal event.
  Whichever wins stands. Activities still in flight after termination may append non-terminal
  events after the terminal one. They are kept as recorded.
- Recovery cannot write the worker's final usage. The run keeps the usage recorded after its
  last completed model step. Calls in flight are covered by the ambiguous holds, not by usage.

## Verification

`tests/integration/run-outcome-recovery.api.test.ts` uses real PostgreSQL, Keycloak, Temporal
and the real worker with a scripted model. It covers: a workflow terminated after its first
recorded model step (failed with the reason, usage and events kept, one terminal event, task
failed, audit and outbox, retry creates a distinct run that finishes); a healthy long-running
workflow (watching, not touched, finishes by itself, check reads closed); Temporal unreachable
(unknown, then recovered once it answers); missing history (unknown, hourly); an unsettled paid
call (hold ambiguous in full, named in the reason and event); two reconcilers racing a late
worker `finishRun` (exactly one terminal event and one task transition, and the database refuses
a second one); an old run whose task acquired a newer run, or moved on (the task is untouched);
concurrent passes (one claim); isolation (another tenant and non-members get 404; members and
auditors read; humans cannot write checks or close holds).
