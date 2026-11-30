# ADR-0182: Revalidated scan skips, and a project's Next task

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api (work, projects), contracts, database, web
- **Amends:** ADR-0098 (bounded pair search), ADR-0106 (scan continuation), ADR-0152 (Find
  runnable work), ADR-0165 (runnable blockers)
- **Requirements:** WORK-002, RUN-013
- **Decision maker:** founder (pre-approved implementation, 2026-11-29)

## Context

1. **A continued scan could miss an employee who became usable.** The pair scan carries across
   pages the employees an employee blocker ruled out (a paused employee, an offline or outdated
   pool, a missing route). Its fingerprint covered only the task and employee ids. When a
   founder's first private worker came online, the ids and their order stayed the same, so
   **Check more pairs** kept skipping that employee and could report another employee, or none.
2. **Nothing recorded which task matters next.** The project task list sorts by lifecycle state
   and last update. The runnable finder sorts by repository readiness and creation order. Neither
   records a person's decision that one particular task is next.

## Decision

### 1. A carried skip is revalidated before it is relied on

- The scan position (signed cursor, `v: 2`) records each skipped employee with the index of the
  pair whose preview ruled it out (`skip: [{a, i}]`). The fingerprint also covers the execution
  policy version (`basis`), so a policy change restarts the scan (`restarted`), as ADR-0106 says
  it should.
- A continuation first previews that pair again for each carried skip, at most `MAX_PREVIEWS - 1`
  of them. These rechecks count toward the preview bound (`evaluated`, `scan.rechecked`) but not
  toward `checked`, because the pair was already judged. If the employee blocker remains (an
  offline pool, or a heartbeat from a worker that is too old), the skip stays and the scan goes
  on from `next`. If the blocker cleared (`scan.recovered`), that employee is no longer skipped.
  Its pairs from the one that ruled it out up to the earlier `next` (`redo`, `upto`) are judged
  again, and the recheck preview is reused for the first of them. Pairs of other employees below
  `upto` were judged on an earlier page and are not judged again.
- Skips beyond the recheck budget stay skipped without a recheck. They come first in the next
  page's skip list, and the scan is not `complete` while any remain unverified. Each page
  therefore makes progress: it either rechecks up to seven skips or judges at least one new pair.
- A cursor signed before this decision (`v: 1`) restarts the scan. A position whose skips do not
  name pairs of the current sequence is `invalid_cursor` (400).
- The scan stays read-only. Previews start, reserve and call nothing. The project checklist,
  Find runnable work and Find runnable blockers use the same scan.
- Web: Find runnable work says which employees can run again and that the scan went back to the
  pairs it had skipped for them. The restart note now also names the execution policy.

### 2. A project's Next task

- Migration 0165 adds `project_next_tasks`, one row per project. `task_id` is either a task of the
  same project or NULL. A composite FK onto the new key `tasks (tenant_id, company_id,
  project_id, id)` enforces this, so a task of a sibling project or another tenant cannot be
  stored. The row also has `version` (compare-and-set), `updated_by` (written by the member as
  themselves), `updated_at`, and `cleared_state`. RLS is ENABLE and FORCE. Every active member
  can read the row. Owners, admins and members (`task.write`) can write it. Rows are never
  deleted.
- The choice is kept apart from the task. Choosing a task changes neither the task nor its
  version, so an existing run authorization (bound to the task version) is unaffected.
- `GET /v1/projects/:projectId/next-task` (`ProjectNextTask`, `project.read`) returns the choice
  and what the chosen task needs now (`readiness`), judged the way runnable work judges it:
  - `authorized`: an active run authorization starts the task itself. No preview is offered, and
    its start rules are unchanged.
  - `not_coding`: the task names no repository of the project.
  - `no_coding_employee`: no active employee has workspace_write and a model route.
  - Otherwise the bounded pair scan runs over the task's employees (assignee first). The result is
    `runnable` (a match with the start link) or `blocked` (the closest employee, its blockers and
    the remedy), with a link to that employee's existing run preview. A task that is not ready
    shows that blocker.
- `PUT /v1/projects/:projectId/next-task` (`ProjectNextTaskUpdate {taskId | null}`, `task.write`)
  requires If-Match. Send `"0"` while no row exists, otherwise the current version.
  - A stale version is 412. A missing If-Match is 428.
  - A task outside the project is 404.
  - An accepted or cancelled task is 409 `next_task_unavailable`. The service reads the task under
    a share lock, and the guard trigger rechecks it, also under a share lock. A racing acceptance
    or cancellation either waits for the choice and then clears it, or commits first and is seen
    by the choice.
  - Two concurrent choices: one wins and the other gets 412, including two first choices (insert
    with ON CONFLICT DO NOTHING).
- An AFTER UPDATE OF state trigger on `tasks` clears the choice in the same transaction when its
  task becomes accepted or cancelled (`cleared_state`), whoever closed it. That includes the
  tracker sync's service principal. The trigger is a SECURITY DEFINER under `app.definer =
  'project-next-task'` and sees only the current tenant's rows.
- Choosing or clearing records audit `project.next_task_chosen` / `project.next_task_cleared`
  and the outbox event `ProjectNextTaskChanged`. It starts, authorizes, reserves and dispatches
  nothing.
- Web: a **Next task** section on the project Tasks tab, above the Active list, shows:
  - the chosen task and its state;
  - the runnable employee with "Open X's run preview", or the first blocker with its remedy and
    the preview link;
  - who chose it.
  It also has Change (a dialog listing this page's active tasks) and Clear. An auditor sees the
  section without the controls.

## Consequences

- A continuation can spend up to seven of its eight previews rechecking skips. A scan with many
  employees blocked by their own setup takes more pages, but it never skips an employee whose
  blocker cleared. The crowd scenario in `first-run-scan` now needs eight previews on page two
  (seven rechecks and the ninth employee). It still checks nine pairs in total.
- `RunnableWork.scan` gains `rechecked` and `recovered`.
- The new key on `tasks` is an index build. The new table starts empty. Every function is
  plpgsql, so nothing reads a FORCE RLS table when the migration creates it.

## Tests

- `integration/runnable-work.api.test.ts`:
  - Page one rules out two employees (offline pools). After the pool of the employee who was not
    the carried best comes online, the continuation finds that employee.
  - With the pool still offline, or after a heartbeat from a too-old worker, the carried skips
    hold and the answer is unchanged.
  - A policy change restarts the scan.
  - Another project's cursor is refused.
  - No run, authorization, hold or pool job is created.
- `integration/first-run-scan.api.test.ts`: the recheck charge on a page with eight carried skips.
- `integration/project-next-task.api.test.ts`:
  - Choosing creates no dispatch and leaves task versions and authorizations unchanged.
  - Stale, missing and malformed preconditions are refused.
  - Two teammates choose concurrently, including on a first choice.
  - An authorized blocked task, a task that is not ready, and a task that is not a coding task.
  - An auditor (read, 403 on write).
  - Tasks of a sibling project and of another tenant (404), and a database refusal of a
    cross-project reference.
  - Acceptance clears the choice inside the accepting transaction. Cancellation clears it through
    the API. A choice of a closed task is 409.
  - A cancellation racing a choice, in both orders.
