# ADR-0128: Start the first coding run from a tested baseline, and the one-repair choice in plans and deferred runs

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api (runtime, engineering, planning), worker, database, contracts, web
- **Amends:** ADR-0118 (baseline checks), ADR-0122 §2 (one repair of a failing final test),
  ADR-0056 (run intents), ADR-0062 (plan launch), ADR-0074 (base selection)
- **Requirements:** LIF-003, RUN-005, RUN-013, NFR-003

## Context

1. **The tested commit was not the run's commit.** Setup can show a current passing baseline
   check for the selected task and employee. The worker resolved the default-branch head again
   when it prepared the workspace. A founder could check one revision and spend the first run on
   another one, pushed in between.
2. **The repair choice existed only for direct starts.** ADR-0122 lets a person starting a coding
   task allow one repair of a failing final test. The same task launched from an applied plan, or
   authorized to start when its dependencies clear, could not ask for it (ADR-0122, "Not done").

## Decision

### 1. Start from this tested baseline

- **Request.** `RunStart.baselineCheckId` (optional). Only the id comes from the request. The API
  resolves every fact from the check's row, under the tenant's RLS. Another tenant's check, or an
  unknown one, is `404`.
- **Head.** The controller reads the provider's default-branch head for the check's repository
  just before the start transaction. No network call holds the task lock.
- **Re-check, under the task lock** (`apps/api/src/runtime/tested-baseline.ts`):
  - The check completed and its report passed. Otherwise `409 baseline_start_unavailable`.
  - It tested the task's current repository. Otherwise `409 baseline_start_stale`.
  - It ran on the employee's execution environment (the platform worker, or the same pool).
    Otherwise `409 baseline_start_stale`.
  - Its profile runner and version are the repository's now. The profile row is read under a
    share lock, so a concurrent change waits for, or beats, the start. Otherwise
    `409 baseline_start_stale`.
  - Its runner image is the image that profile runs now. Otherwise `409 baseline_start_stale`.
  - The head read just before is the tested commit. A moved head is `409 baseline_start_stale`.
    An unreadable head is `409 baseline_start_unavailable`, never "current".
  - The run would not continue a reviewed pull request (ADR-0074). Such a run is
    `409 baseline_start_unavailable`; reviewed-PR continuation keeps its own base selection.

  Any refusal creates no run, no dispatch and no spend reservation.

- **Pin.** Migration 0115 adds `agent_runs.baseline_check_id` (composite FK to the check) and
  `baseline_sha`. Neither role holds an UPDATE grant on them. A BEFORE INSERT trigger fills
  `baseline_sha` from the check itself, replacing any value supplied. It refuses a check that is
  not completed and passing, or is of another company, repository or pool, or ran another
  profile than the run's snapshot. `RUN_QUEUED`, the audit metadata and `AgentRun` carry
  `baselineCheckId` and `baselineSha`.
- **Preparation, both paths.** The worker reads the pin (`apps/worker/src/baseline-pin.ts`).
  - Platform: `prepareWorkspace` downloads the pinned commit instead of the head.
  - Pool: `poolWorkspacePlan` sends the pinned commit as the base, with no writes. The pool
    contract and `pool.ts` are unchanged. `poolWorkspacePrepared` refuses any other prepared
    commit.

  `WORKSPACE_PREPARED` records `testedBaseline: { checkId, sha }`. A branch advance after
  authorization never moves the run. If the commit cannot be downloaded, the run fails
  `BaselineUnavailable` at preparation, before its first model call. A transient provider error
  is retried. A continuing rework is refused a pin at start, and the worker gives a continuation
  precedence over any pin.

- **Not evidence.** A baseline pass describes the unmodified code only. The run's own
  pre-publication report decides draft or ready, and only that report is evidence. No evidence
  record refers to the check.
- **UI.** Beside a current passing check, the setup panel offers **Start from this tested
  baseline**. It shows the repository, the branch and short SHA, the test profile and the
  execution environment. The checklist's ordinary Start run stays available, including on a
  failing baseline.

### 2. The one-repair choice in plans and deferred runs

- **Persisted at authorization.**
  - `RunIntentPut.testRepair` and `PlanLaunchItem.testRepair` are optional and default to false.
  - Migration 0115 adds `task_run_intents.test_repair`, `NOT NULL DEFAULT false`, so every
    existing intent is false.
  - Neither role holds an UPDATE grant on it, and the intent guard keeps it unchanged.
  - `RunIntent.testRepair` and the plan launch view (`launch.testRepair`) show it. The audit
    metadata records it.
- **Checked when authorized.** The choice needs a task with a repository and an employee with
  workspace tools, as for a direct start. Otherwise it is `409 test_repair_unavailable`. In a plan
  launch, only that item is refused.
- **One run creator.** Immediate plan starts and deferred starts pass the choice to
  `RuntimeService.createRun`, the same creator a direct start uses. When a dependency clears,
  `startAuthorizedWork` re-runs readiness and `createRun` re-checks the repository and tools. A
  repository or workspace tool gone while waiting fails the intent (`not_ready`, with the
  reason), with no run and no reservation.
- **Unchanged.**
  - The one-repair ceiling, the deferred run's policy limits and deadline at authorization, and
    the per-item launch results.
  - One run per authorization. A replayed launch reports `already_launched`. A replayed release
    finds the intent bound to its run.
- **UI.**
  - The task page's "Authorize a start" form offers the choice on a task with a repository.
  - The waiting intent says whether the run may repair one failing final test.
  - The plan launch sheet offers it per coding task, and the launch table shows it.

## Consequences

- The first coding run tests exactly what the founder saw pass. A push between the check and
  the start is refused visibly instead of being run unseen.
- One extra provider head read per baseline start, before the transaction.
- A pinned commit that no longer exists stops the run before it costs a model call.
- **Not done.**
  - Plan launches and run intents cannot start from a tested baseline. A deferred start happens
    later, when a pinned head is likely stale.
  - The runner-image refusal is not exercised end to end, because the image is a code constant.
