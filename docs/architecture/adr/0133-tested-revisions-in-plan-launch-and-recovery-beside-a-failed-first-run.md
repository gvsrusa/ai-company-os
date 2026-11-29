# ADR-0133: Tested revisions for immediate plan launches, and the recovery action beside a failed first run

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api (planning, work), contracts, web
- **Amends:** ADR-0128 (start from a tested baseline), ADR-0062 (plan launch), ADR-0094 (first
  deliverable), ADR-0056 (run intents)
- **Requirements:** LIF-003, RUN-013, NFR-003

## Context

1. **Plan launches lost the tested baseline.** ADR-0128 lets a founder start the first coding run
   from a passing baseline check, but only from the setup panel. A ready coding task launched from
   an applied plan could not be pinned (ADR-0128, "Not done").
2. **A failed first run was a dead end in setup.** When the first coding run failed, the checklist
   offered **Open the run** only. The founder had to find the task, retry it, then come back to
   start again.

## Decision

### 1. Start from this tested revision, per plan launch item

- **Request.** `PlanLaunchItem.baselineCheckId` (optional). Only the id is accepted. Every other
  fact comes from the check row under the tenant's RLS.
- **Head before locks.** `PlanLaunchService.observeHeads` reads the provider head of each pinned
  item's check after the readiness pass and before the launch transaction, as the direct start
  does. No network call holds a task lock. A check the caller cannot see (another tenant's,
  unknown) refuses only its item (`not_found`).
- **Same validation, same boundary.** Inside the item's existing savepoint, after the repository
  attach and the ready move, `RuntimeService.createRun` receives
  `baseline: { checkId, observedHeadSha }` and runs `assertTestedBaseline` (repository, pool,
  profile version, runner image, head, passing result, reviewed-PR continuation). The database
  trigger of migration 0115 still fills the pinned commit itself.
- **Immediate starts only.** An item that waits for open work (including work added since the
  sheet was read) is refused with `baseline_start_unavailable` (`reason: dependency_open`). No
  run intent is recorded for it; the founder can launch it again without the pin to authorize a
  deferred start.
- **Refusal leaves nothing.** Any refusal rolls the savepoint back: no ready transition, intent,
  run, dispatch, spend reservation or launch record for that item. Other items proceed.
- **Replay.** The idempotency key returns the stored launch outcome. A new submission reports a
  started item as `already_launched`.
- **Visible.** The launch view's `launch.baselineSha` shows the pinned commit. The launch audit
  records `baselineCheckId` per item.
- **UI.** For each item that can start now and has a repository, the launch sheet shows a
  checkbox when the setup selection (`GET /v1/tasks/:id/baseline-check`, first employee offered)
  has a current passing check. Its help text names the repository, branch and short SHA, runner
  and profile version, and the execution environment.

### 2. The next task action beside a failed coding run

- **Contract.** `CodingSetupStep.recovery` (optional, on `inspect_result`) and the action kind
  `retry_task` (needs `task.review`, the transition endpoint's permission).
- **Derived from the records.** The checklist reads the task state and version, the caller's
  role, the active unexpired run intent and the first open dependency in its transaction:
  - Failed, waiting for nothing: **Move task to Ready**, held to the version read
    (`recovery.taskVersion`).
  - Ready (a refused dispatch restored it, or it was retried): **Open the run preview** with the
    failed run's employee and the task's repository.
  - Waiting for open work with an active authorization (`await_authorization`): the authorization
    moves the task to Ready and starts the run when that work is accepted. The checklist says so
    and links to that work. When the task changed since the authorization, it says the
    authorization will not start and offers to authorize again.
  - Waiting without an authorization: the work it waits for.
- **Inspect failed run** stays as the first link in every case. An earlier attempt that did not
  succeed stays as a `First attempt (…)` link after a replacement run starts.
- **Reuse.** The setup form is the task page's transition and confirmation (reason recorded).
  The start goes through the task page's start form. A stale tab is refused: `412` on the
  transition, and one live run per task on the start. A concurrent cancellation or replacement
  run invalidates the old action the same way.
- **Activation unchanged.** Only the recorded human acceptance completes the first deliverable.

## Consequences

- The tested-revision choice reaches plan launches without a second validation path.
- One provider head read per pinned item before the launch transaction.
- No migration: the pin uses ADR-0128's columns.
- **Not done.**
  - Deferred starts (run intents) still cannot be pinned; a pinned head would likely be stale
    when dependencies clear.
  - The sheet offers the check found for the first employee listed; choosing another employee
    on another environment is refused for that item.
