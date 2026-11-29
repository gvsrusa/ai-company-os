# ADR-0081: Fence pre-ledger workers before activating spend limits

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, worker, database, contracts, web
- **Requirements:** OPS-002 (spend limits), RUN-003 (budgets), RUN-012 (private pools), ORG-003
  (planning), NFR-002 (tenant isolation)
- **Amends:** ADR-0069 (resolves the deferred "old worker processes are not fenced" limitation),
  ADR-0065 (dispatch recovery)
- **Decision maker:** founder (pre-approved implementation, 2026-11-28)

## Context

ADR-0069 holds a project's monthly limit by reserving every paid call in the worker before it is
sent. A worker built before the ledger does not run that code. Task runs and planning runs were
all started on one Temporal task queue (`TEMPORAL_TASK_QUEUE`), so during a rolling deployment an
old worker process could pick up new work and call a paid provider with no reservation. Upgrading
the API alone could not guarantee the cap, and "activation" (ADR-0069 §1) looked only at runs
created before the ledger existed.

## Decision

### 1. A queue only ledger-capable workers poll

- All new task runs and planning runs are started on the **spend-ledger queue**
  `TEMPORAL_LEDGER_TASK_QUEUE` (API and worker; unset: `TEMPORAL_TASK_QUEUE` + `-ledger-v1`,
  `@aicos/domain` `spendLedgerTaskQueue`; it may not equal the base queue). Older workers know
  only the base queue, so they never receive this work.
- The current worker runs one Temporal worker per queue on one connection (`createWorker`): the
  ledger queue and the base queue, so it also finishes work older API processes started there
  (every activity it runs reserves, whatever its queue). Health is `RUNNING` only while both poll;
  one failing stops the other.
- Activities have no explicit queue, so a workflow's activities, retries and the planner's
  activities stay on the queue it was started on.

### 2. The routing decision is persisted (migration 0068)

- `agent_runs.execution_route`, `plan_drafts.execution_route` and
  `run_dispatches.execution_route`: `legacy | ledger`, default `legacy`. Existing rows and rows
  written by an older API process (which does not know the column) are `legacy`; the current API
  writes `ledger` when it creates a run or a draft. No role may update it; `run_dispatches` copies
  its run's value on insert (trigger) and its guard keeps it.
- Dispatch (`RuntimeService.dispatchRun`, `PlanningService.dispatch`) chooses the queue only from
  the persisted route (`taskQueueFor`): a recovered or retried dispatch of a ledger run goes to
  the ledger queue; a legacy run stays on the base queue it was created for.
- Dispatch recovery: the original `auth.claim_pending_run_dispatches(int, int)` (called by older
  API processes, which would start the workflow on the base queue) now leases **only legacy**
  records. The current reconciler calls `auth.claim_pending_run_dispatches_routed`, which leases
  all and returns each record's route.

### 3. A database fence behind the queue

The run-bound worker policies (`agent_runs_worker`, `plan_drafts_worker_read`,
`plan_drafts_worker_update`) show a `ledger` row only when the transaction declares the
spend-ledger capability, `app.spend_ledger = '1'` (`auth.worker_spend_ledger()`). The current
`withRunTx` sets it; code from before the ledger never did. Model endpoints, tenant secrets and
every other worker policy are anchored on those rows, so a misrouted pre-ledger worker gets no
run, no endpoint and no credential for ledger work: it cannot send a request. This is a version
fence against our own older code, not a security boundary against a hostile worker (the worker
role is already trusted with the envelope key). `touchTenantSecret` copies the setting (only its
fixed value) into its own short transaction.

### 4. Activation accounts for work outside the ledger

- History (`unresolvedHistory`, used when a new limit is saved): runs and planning runs with
  route `legacy` that could have spent in the month (not ended, or ended this month) replace the
  former "created before the ledger" test; paid calls of unknown cost as before; and **paid
  private-pool jobs that can still send a request**: a `model_step` job queued or leased, or
  expired/cancelled within 10 minutes after being leased (a pool may still be running it), whose
  run reserved a priced private-pool call (or whose run is legacy). Any of them → the new limit
  binds next month (`spend_history_unresolved`, as in ADR-0069).
- Drain: a limit whose month has come is **enforced** (`enforcedThisMonth`: every reservation is
  checked against it, unchanged) but **declared active** (`activeThisMonth`) only while no work
  outside the ledger remains: legacy runs queued or running, legacy drafts generating, and open
  paid pool jobs. Until then the answer carries `deferral.code = spend_work_unfenced` and lists
  that work (`unfencedWork`, oldest 50, `unfencedWorkTotal`). It becomes active when the work
  finishes or is cancelled; nothing has to be saved again. `availableMicros` is reported whenever
  the limit is enforced.

### 5. Capable worker offline

`ledgerWorkers.state` on `GET /v1/projects/:projectId/spend-limit`: `online` when Temporal
lists a workflow poller on the ledger queue seen in the last 2 minutes (DescribeTaskQueue,
cached 10 s per API process), `offline` otherwise, `unknown` when Temporal could not be asked;
with `waitingTaskRuns` (ledger runs still queued) and `waitingPlanningRuns` (ledger drafts still
generating). New work is never redirected: with only older workers running it stays queued in
Temporal until a capable worker polls (or its workflow times out and is reconciled as before).

### 6. UI

Project → Activity → Model spend: the hard limit reads "enforced, not yet active" while work
drains; a "Spend-ledger workers" row (Running / None running / Unknown, with what waits in the
queue); and an "Outside the spend ledger" table (run, plan draft or pool job, linked, with its
state; phone folds the time into the second line). The deferral message names the reason.

## Consequences

- During a rolling upgrade: deploy the migration, then workers, then the API. An older API still
  writes legacy rows and starts them on the base queue, which both worker generations drain;
  those rows count against activation until they end. Once the API is upgraded, no new legacy
  work appears.
- A project with legacy-route work in the current month gets a new limit from next month (also
  runs that the post-0055 worker executed: which worker ran a legacy run cannot be proven).
- Renaming the ledger queue while ledger work is queued strands that work until a worker polls
  the old name; the suffix is versioned (`-ledger-v1`) so a future capability fence can bump it.

## Deferred

- No API-side "worker offline" readiness note on run preview; the reason is shown on the
  project's Model spend panel.
- Pool spend already settled this month is trusted as recorded; a duplicate execution of a
  finished job (ADR-0069 §7) is not counted as unresolved after the 10-minute window.

## Tests

- `tests/integration/spend-ledger-fence.api.test.ts` (real Postgres, Keycloak, Temporal, the real
  worker and OpenAI-compatible adapter against a counting stand-in, plus a TEST-ONLY pre-ledger
  worker on the base queue that reads its run without the capability and sends an unreserved
  request when it can): with only the pre-ledger worker running, a task run (paid route with paid
  fallback), a crash-recovered run and a plan stay queued on the ledger queue with zero requests,
  the zero cap is active at once and `ledgerWorkers` is offline with 2 runs and 1 plan waiting;
  member reads, other tenant 404; the old claim leases nothing, recovery restarts on the ledger
  queue; without the capability the worker role sees no ledger run, draft or endpoint and cannot
  update the run; the current worker started and restarted refuses all three under the zero cap
  (`project_spend_limit_exceeded`, 0 requests to every route) and is then seen online; a legacy
  run in flight on the pre-ledger worker defers a new limit to next month, keeps it enforced but
  not active (`spend_work_unfenced`) when the month arrives, and it becomes active when the run
  ends; an open paid pool job defers activation until it completes.
- `packages/domain/src/execution-routes.test.ts`: queue derivation and routing.

## Amendment — 2026-11-28 (ADR-0083)

The deferred "no API-side worker offline readiness note" is resolved: run preview carries the
non-blocking `ledger_worker_offline` / `ledger_worker_unknown` reasons and the plan form reads
`GET /v1/tenants/:tenantId/ledger-workers`; queuing stays allowed.
