# ADR-0065: Durable run dispatch, one set of start rules, and review authority on the task page

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, database, contracts, web
- **Requirements:** RUN-003, RUN-012, RUN-013, WORK-002, ORG-003, CAP-005, NFR-002
- **Amends:** ADR-0006 (dispatch), ADR-0056 §run intents, ADR-0061 (dispatch settlement and
  the "follow-up" consequence), ADR-0062 §7 (how a launch writes)
- **Decision maker:** founder (pre-approved implementation, 2026-11-28)

## Context

1. **A crash after commit stranded work.** A run is committed queued, then handed to its
   workflow `agent-run-<id>` after commit. If the API process stopped in between, the run stayed
   queued forever, its task stayed running, and a run intent that started it stayed bound and in
   flight forever (ADR-0061 consequence). Every Temporal error was also treated as "not
   started", although a timeout may mean the start was accepted.
2. **Plan launch wrote task state itself.** `PlanLaunchService` updated `tasks` to ready,
   attached repositories and inserted run intents with its own SQL, so it could drift from the
   task page: no `task.ready` audit, and an existing authorization was only kept because a unique
   index happened to refuse the insert.
3. **The task page guessed.** It showed Accept and Rework to everyone with `task.review` and
   derived blockers from dependency states, so a creator who may not review got a 403 and a
   dependency released by a capability delivery still read as blocking.

## Decision

### 1. TaskDetail carries the rules' answers

`GET /v1/tasks/:id` adds `reviewBasis` (`named_reviewer` | `reviewer` | `sole_reviewer` | null:
`taskReviewBasis` for the caller, ADR-0061 §1) and `blockingTaskIds` (`openDependencies`,
ADR-0061 §2). The task page shows Accept and Request rework only with a basis; otherwise a muted
line names who can (the named reviewer, or another member who may review). The "waiting on"
notice and the advance-start panel use the effective blockers; every dependency stays listed on
the Dependencies tab, a released one marked as no longer holding the task. The mutations re-check
everything.

### 2. Durable dispatch (migration 0051)

- `run_dispatches` — one row per run, written by `RuntimeService.createRun` in the run-creation
  transaction (`pending`, `due_at` = now + 30 s, the run intent it was started on and the
  clearance `cause`). `started` and `refused` are final; scope never changes (guard trigger);
  never deleted. ENABLE + FORCE RLS: members of the tenant read; insert only as oneself while
  pending; update only while pending; composite FKs to the run (and its task) and to the intent.
- `RuntimeService.dispatchRun(ctx, runId, 'now' | 'recover')` is the one hand-off, used after
  commit (task page start, plan launch, authorized starts) and by the reconciler:
  - record not pending → nothing to do (someone settled it);
  - run no longer queued → settle from the run (`refused` only if it records `dispatch_failed`);
  - cancel requested before any workflow → workflow missing: the run ends `cancelled`, task
    ready; workflow present: cancel it again, `started`;
  - offline private pool → refused (`pool_offline`, RUN-012);
  - otherwise `workflow.start` with `WorkflowIdReusePolicy.REJECT_DUPLICATE`; started or
    `WorkflowExecutionAlreadyStartedError` is success.
- Failure classification (`startFailure`): gRPC INVALID_ARGUMENT, NOT_FOUND, PERMISSION_DENIED,
  FAILED_PRECONDITION are definitive refusals; "No connection established" means nothing was
  sent (a refusal on the `now` path, as before — the person is told at once — and retried on the
  `recover` path); anything else (deadline exceeded, dropped connection, unknown) is ambiguous:
  the record stays pending, `attempts` + 1, retried after 30 s × 2^attempts (≤ 10 min) with the
  same workflow id, so it can never start twice.
- Settlement locks the record and requires it pending, so it happens once. With it: `started` →
  the bound intent is consumed (`task.run_intent.consumed`, with the cause); `refused` → the run
  ends `dispatch_failed` (or `cancelled`) **only while still queued**, a `RUN_FAILED`/
  `RUN_CANCELLED` event and a `running → ready` transition are written only when that run was
  just ended, so a later run's task is never reset; the intent fails (`not_ready`, with the
  reason). A refusal and a recovery are audited (`agent_run.dispatch_refused`,
  `agent_run.dispatch_recovered`); a normal start stays on record as `agent_run.queued`.
- `RunDispatchReconciler` (API, every process, every 30 s) leases overdue pending records via
  the definer `auth.claim_pending_run_dispatches` (FOR UPDATE SKIP LOCKED, claim token, 120 s
  lease; the ADR-0062 pattern) and runs `dispatchRun(…, 'recover')` as the tenant's service
  principal under RLS (audited as `service`).
- Plan launch dispatches every committed run and reports the first refusal, instead of stopping
  at the first one.

### 3. One set of start rules

`RuntimeService` exposes transaction-taking steps that the endpoints and plan launch share:

- `markReadyTx` — human move to ready from the current state, every effective dependency
  cleared, version-checked, history entry, `task.ready` audit + `TaskTransitioned`. Used by the
  ready transition, run intents that start work, and launch.
- `attachTaskContextTx` — repository/brief attach under the caller's task lock with the task
  edit's rules (`assertAttachable`: before the first run, of the task's project), `task.updated`
  audit + `TaskUpdated`.
- `putRunIntentTx` — the run-intent rules (startable state, effective open dependency, expiry ≤
  7 days, employee of the company, readiness under the lock). `replace: true` (task page)
  cancels the pending intent first; `replace: false` (launch) refuses with
  `reason: intent_exists` and keeps the existing authorization.

Plan launch keeps its draft lock, reviewed-version check (412 for the whole request), per-item
savepoints and replay records, and calls these steps plus `createRun`.

## Consequences

- A run committed before a crash is started within about a minute of the API coming back (or
  by any other API process), exactly once; its intent settles from what actually happened.
- A start that Temporal may have accepted is no longer reported as failed; the run shows as
  queued until the reconciler confirms it.
- Runs created before 0051 have no record and are not recovered.
- A launch item whose task already has an authorization is refused with a reason instead of a
  generic conflict.

## Tests

- `tests/integration/task-review-basis.api.test.ts`: sole founder's basis, then a second reviewer
  (basis gone, accept and rework 403, the member may); a named reviewer only; another tenant
  404; a delivered capability's provider task in review no longer blocks while an unrelated open
  dependency does (ready transition agrees), then nothing blocks.
- `tests/integration/run-dispatch-recovery.api.test.ts`: normal dispatch settles the record and
  leaves nothing for the reconciler (settled records are final); RLS hides records from other
  tenants and non-members; crash before start → one workflow; Temporal accepted but not recorded
  → found and settled; racing dispatchers → one settlement, one workflow; cancel during recovery
  → never started, cancelled, task ready; intent consumed exactly once with its cause; a stale
  refusal does not reset a later run's task.
- `tests/integration/plan-launch-runtime-rules.api.test.ts`: manual start racing launch → one
  run; existing intent kept and refused while other items start (with `task.ready` audit);
  stale version launches nothing. `plan-outcomes-launch.api.test.ts` still passes.
- `apps/api/src/runtime/start-failure.test.ts`: failure classification.
