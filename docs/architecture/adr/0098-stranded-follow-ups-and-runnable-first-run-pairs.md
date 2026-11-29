# ADR-0098: Stranded follow-ups, and a runnable first-run pair

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, contracts, web
- **Amends:** ADR-0051 (work queue), ADR-0058 (browser push), ADR-0094 (first deliverable)
- **Requirements:** NFR-002 (tenant isolation), RUN-013, WORK-002

## Context

1. **Failed runs and blocked tasks could reach nobody.** The work queue gave a failed task to the
   person who started its latest run, or to its creator when it had none. It gave a blocked task
   to the person who blocked it, or to its creator when an agent or the system blocked it. When
   that person was suspended, had left or lost `task.review` (the authority a retry or an unblock
   needs), the item was in no active teammate's queue. Browser push re-checks the subscriber's
   own queue, so nobody was notified either. Ready plans already had a fallback (ADR-0095).
   Two runs created at the same instant could also resolve to either one.
2. **The first-run checklist could look stalled while a run could start.** It chose an AI
   employee first, then a ready task, then previewed only that pair. An offline pool or a
   blocked dependency on that one path showed setup as stuck, even when another pair could
   start. Every blocker the preview did not name (task or policy) linked to AI employees, so a
   used-up project spend limit sent the founder to the wrong page.

## Decision

### Who acts on a failed or blocked task

- The **responsible person** is unchanged and is never rewritten: the initiator of the task's
  latest run (newest `created_at`, ties broken by the larger run id), or the creator when there
  is no run or no initiator. For a blocked task it is the human actor of the newest transition
  into `blocked` (ties broken by the larger transition id), or the creator when an agent or the
  system blocked it.
- They receive the item while they are an active member whose role holds `task.review`
  (`ineligibility`, the same check the review rules use). Otherwise the item goes to owners and
  admins, who hold that authority. Each of them gets it once, and ordinary teammates never do.
  The item's `actor` is `{role: admin}`. The new optional `routedFrom
{userId, as: run_initiator | task_creator | blocker, reason}` names the stranded person, and
  `detail` explains whose work it is and why it fell to admins.
- The decision is made from current membership on every read, and nothing is stored.
  Reinstating the person returns the item to them. Retrying the task, resolving the blocker or
  cancelling it removes the item for everyone. Reading or receiving the item grants nothing: the
  transition endpoint authorizes the retry or unblock itself.
- A `blocked_task` item carries `transitionId`, the blocking transition it stands for. A
  `failed_run` item's `runId` is the deterministic latest run.

### Push makes the same decision

The sender already delivers only what the subscriber's own `GET /work-queue` would show, so
fallback recipients are pushed with the same rule. Two changes:

- **The episode must be current.** For `failed_run` deliveries that do not name a run intent,
  and for `blocked_task` deliveries, the planner's episode (`task:<id>:<transition into the
state>`) must still be the newest transition into the task's current state at send time. If
  the task was retried and failed again, the earlier delivery is skipped, and the new failure
  has its own delivery.
- **The lock-screen text changes for a fallback recipient.** A fallen-back failed run reads "A
  failed run needs someone to act in …", because the reader did not start it.

A suspension does not plan new deliveries. A fallback is pushed when the failure or blocking
event's delivery is sent while the person is already suspended, and it is shown in the queue in
every case.

### A runnable first-run pair

- Before any coding run starts, steps 5 to 8 of the checklist are judged on one concrete pair,
  found by running `RuntimeService.previewRun`, the checks a start makes, over:
  - the project's ready tasks that name one of its repositories, with verified repositories on
    usable connections first, at most 5 tasks;
  - for each task, the same company's active employees that have `workspace_write` and a model
    route: the task's assignee first, then employees the policy allows, then the rest.
- The search stops at the first pair that is ready and has the coding tool. It runs at most 8
  previews.
- A blocker that belongs to the task (not ready, an open dependency) skips that task for every
  employee. A blocker that belongs to the employee (paused, retired, its pool, its routes, or a
  paid route under the project's spend limit) skips that employee for every task. Skipped pairs
  count as judged.
- If no pair passes, the pair shown is the evaluated one with the fewest blockers. Its first
  blocker links to the control that resolves it:

  | Blocker                  | Link                                                                                       |
  | ------------------------ | ------------------------------------------------------------------------------------------ |
  | Model route              | Execution policy                                                                           |
  | Task not ready           | The task                                                                                   |
  | Open dependency          | The task it waits for (`firstOpenDependency`)                                              |
  | Spend limit used up      | The new `raise_spend_limit` action, on the project's spend-limit section (`policy.manage`) |
  | Employee or pool problem | That employee                                                                              |

- `CodingSetup.pairing` reports:
  - `outcome` (`runnable` or `blocked`), the task, employee and repository;
  - how many previews ran, and how many candidate pairs there were;
  - `complete`: false when the bound stopped the search before a runnable pair was found and
    before every candidate was judged;
  - up to 20 other ready tasks.
- `GET /projects/:id/coding-setup?task=<id>` (`CodingSetupQuery`, strict) checks that task
  instead. It must be one of the project's open tasks with a repository, otherwise 404. The
  checklist offers this choice when nothing could start or the search was incomplete.
- `start_run` targets the task with `agentId`, and the task page's start form opens on that
  employee. The start re-checks everything. A dependency added after the preview is refused with
  409 and nothing is recorded.
- Viewing the checklist creates no task, run, run intent or spend reservation.
- Once a coding run has started, `pairing` is null and ADR-0094's evidence-based progress
  stands unchanged.

## Consequences

- Retries and unblocks no longer depend on one person staying active. Owners and admins see
  whose work it was, and history keeps the original initiator, creator and transition actor.
- No migration is needed: both decisions are read-side, made over existing records.
- The checklist read costs up to 8 run previews, each its own short read transaction. The
  ledger-worker observation those previews share is cached (ADR-0083).
- A suspension does not plan pushes. Planning on membership changes would need its own event
  type and is left for later.

## Tests

- `tests/integration/stranded-follow-ups.api.test.ts`. Queue cases:
  - a suspended run initiator, the tie between two runs created at the same instant, a lost
    role;
  - reinstatement and retry removing the fallback;
  - a task with no run, a suspended human blocker, resolving the blocker, a nonhuman blocker;
  - another tenant and an ordinary teammate.

  Push cases: sent to the admin with the new text; skipped after reinstatement, after a retry,
  and as an obsolete episode once the task failed again; blocked tasks pushed, or skipped once
  resolved.

- `tests/integration/first-run-pairing.api.test.ts` covers:
  - an offline-pool employee ahead of usable ones, and a dependency-blocked task ahead of a
    runnable one;
  - assignee preference, an auditor's read-only view, no side effects;
  - a dependency added between preview and start (409);
  - an exhausted spend limit linking to the limit;
  - a bounded, incomplete search with `?task=`, bad input, and another tenant (404).
