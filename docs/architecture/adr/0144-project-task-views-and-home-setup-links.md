# ADR-0144: Project-wide Active and Finished task views, and Home links to the next setup action

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api, contracts, web
- **Amends:** ADR-0138 (Home's "Continue first deliverable"), ADR-0098 and ADR-0114 (the start
  link with the judged employee and repository)
- **Requirements:** WORK-001, RUN-013
- **Decision maker:** founder (pre-approved implementation, 2026-11-29)

## Context

`GET /v1/projects/{projectId}/tasks` paged tasks oldest created first. The project's Tasks tab
read one page of 100 and sorted that page with failed and blocked tasks first, while its header
counted the whole project from the dashboard. A project with more than a page of older finished
work could show "1 blocked" beside "No active tasks on this page.", and the Finished list could
not be paged separately.

Home's "Continue first deliverable" (ADR-0138) already knew the checklist's next step, its target
and whether the reader may take it, but its button always opened the project checklist.

## Decision

### 1. Active and Finished views of the project's tasks

`GET /v1/projects/{projectId}/tasks` takes `view` (`created` default, `active`, `finished`) and an
optional `state` (`TaskListQuery`, strict).

- `created` is the original listing, unchanged (creation order, the same cursor).
- `active`: states `ACTIVE_TASK_STATES` = failed, blocked, in_review, running, ready, proposed.
  Ordered by that list's position, then `updated_at` descending, then id.
- `finished`: `FINISHED_TASK_STATES` = accepted, cancelled. Ordered by `updated_at` descending,
  then id.
- `state` narrows a view to one of its own states. A state outside the view, or any `state` with
  `created`, is `validation_failed`.

The project, view and state predicates run in SQL before `LIMIT`. The cursor is the last row's
full sort key `{r, ts, id}` (state rank, exact `updated_at` text, id), sealed with
`CursorCodec.seal` to `tasks:{tenant}:{project}:{view}:{state|*}`. On unchanged data it pages each
row exactly once, rows with the same rank and time included. Reusing it on another project, view
or state, or swapping it with a creation-order cursor, is `invalid_cursor` (400). Another
tenant's project, like an unknown one, is `not_found` under RLS. The response is the existing
`TaskPage`, and no migration is needed.

The two lists are exported from `@aicos/contracts`. The Tasks tab reads its state counts from
the dashboard's `tasksByState`, which groups by the same `state` column, so a count and the
filtered list under it always agree.

### 2. The Tasks tab

The Tasks tab reads the Active view (50 per page, `?cursor=`) and the Finished view (25 per page,
`?finished=`). Each list pages on its own. Paging one keeps the other's cursor and the filter.
Each state count in the Active header links to `?taskState=<state>`, which lists that state
project-wide. The current filter is marked `aria-current` and "All active" clears it.
`ListPages` gained optional `param` and `keep` props for a page with two pageable lists. With
the defaults its links are unchanged.

### 3. Home links straight to the next setup action

The checklist's action-to-destination mapping (`actionHref`, `taskHref`, `subjectHref`) moved
from the project page into `apps/web/src/components/setup-actions.ts`, and the checklist and
Home both use it. `setupLink` turns the step Home names into one of three results:

- `act`: the reader may act and the action has its own page: the application's repositories
  (register or verify), the integrations, the employees or policy, the task (prepare, start with
  `?agent=&repo=` as judged, review, reassign), the run inspector, the spend limit or the
  portfolio. Home shows the action's label as the primary button and keeps "Full checklist" beside
  it.
- `checklist`: the action's form lives in the checklist (create a task, the in-place Retry of
  ADR-0133), the step only waits, or nothing is left. The button stays "Continue first
  deliverable".
- `other`: someone else must act. Home shows the checklist's label naming who may act, and a
  "View the record" link to the step's subject or the action's target.

`FirstDeliverableResume.selected.actionStep` is the step Home links from. It is the first step to
do, else (when nothing is to do) a done step that still offers its action. A clean run preview is
done and offers "Start …'s coding run", while the next step only waits for that run. `next` keeps
its meaning, so Home and the checklist still name the same next step.

Opening Home and following any of these links only reads. The tests show that no run, run
authorization, baseline check, acceptance or audit event appears. The destination rechecks
authority and versions on submit. A task accepted in another tab makes Home report the acceptance
on its next read, and a stale page's submit is refused.

## Consequences

- Callers that page the default listing see no change.
- No index was added. The views filter by `project_id` and `state` within one project. If large
  projects show it in timings, add an index on `(tenant_id, project_id, state, updated_at)`.
- The Active view's order is a contract: changing `ACTIVE_TASK_STATES` changes the API order,
  the Tasks tab and the counts together.

## Tests

- `tests/integration/project-task-views.api.test.ts`: more than a page of older finished tasks
  ahead of a newly blocked task, which is on the first Active page and under the blocked count;
  every count against its filtered list; Finished paged independently and exactly once;
  equal-time rows paged once in id order; cursors refused across projects, views, states and
  the creation-order listing; a cleared blocker updates count and list; validation; another
  tenant and no membership.
- `tests/integration/first-deliverable-home-links.api.test.ts`: the repository that needs
  verification, a ready task with the selected employee and repository, the task waiting for its
  reviewer (reviewer, creator, auditor), a task accepted in another tab with a stale submit
  refused, and no side effects from reading Home or the destinations.
- `apps/web/src/components/setup-actions.test.ts`: the link resolver for every result kind.
