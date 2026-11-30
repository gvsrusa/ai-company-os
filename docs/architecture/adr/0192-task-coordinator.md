# ADR-0192: A task's coordinator (the person responsible for moving it forward)

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api (work), contracts, database, web
- **Amends:** ADR-0144 (project task views)
- **Requirements:** WORK-002, ORG-003
- **Decision maker:** founder (pre-approved implementation, 2026-11-29)

## Context

A task records who created it, the AI employee assigned to run it and the person who reviews
it. None of these says who agreed to get it ready. When two founders split a backlog, or a
generated task stalls before its first run, nobody is visibly responsible. The project's Active
view is where people already look for open work, so claiming should happen there.

Run authorizations bind the task's version (ADR-0044). If claiming changed the task, it would
void approved run terms, so coordination has to live outside the task.

## Decision

1. **Storage.** Migration 0175 adds `task_coordinator_assignments`, an append-only table.
   The row with the highest `revision` names the task's coordinator. A task with no row is
   unclaimed. No backfill: every existing task stays unclaimed until someone takes it. Each row
   records:
   - the coordinator;
   - the previous coordinator, which the database sets from the latest row;
   - who made the assignment, as themselves;
   - when it was made.

   The table uses composite FKs to `tasks (tenant_id, company_id, project_id, id)` and to
   `memberships (tenant_id, user_id)`. Rows cannot be updated or deleted. RLS is ENABLE+FORCE:
   any active member may read, and only an active owner, admin or member may insert.
2. **Compare-and-set on its own revision.** `PUT /v1/tasks/:taskId/coordinator` takes
   `{ coordinatorId }` with If-Match set to the coordination revision (`"0"` while the task is
   unclaimed). It never uses the task's version.
   - The database accepts a row only as the next revision. `UNIQUE (tenant_id, task_id,
     revision)` lets exactly one of two racing claims commit.
   - The loser, or a stale hand-off, gets 412 `task_coordinator_changed`. The response names
     the current coordinator and carries their revision as the ETag, so the person can reload
     and decide.
   - Naming the current coordinator again records nothing.
3. **Who can coordinate.** The coordinator must be an active owner, admin or member of the
   tenant, which the API and the guard trigger both check. Anyone else gets 422
   `coordinator_not_eligible`: a suspended member, an auditor, another tenant's user or an
   unknown id. A coordinator suspended later stays named (`state: 'suspended'`) until any
   writer takes the task over or hands it on.
4. **Open tasks only.** The task row is read under a share lock. An accepted or cancelled task
   returns 409 `task_coordination_closed`, and its last coordinator stays on record.
5. **Separate from authority.** Taking or handing off a task does not change the task's
   version, assignee, reviewer, runs, pool jobs or run authorizations. It grants no review or
   execution permission. Write access is `task.write`, and auditors read only. Audit actions
   are `task.coordinator_taken` and `task.coordinator_handed_off`, with outbox
   `TaskCoordinatorChanged`.
6. **Read model.** `GET /v1/tasks/:taskId/coordinator` returns `TaskCoordinator`:
   - `revision`, `coordinator`, `assignedBy` and `assignedAt`;
   - the latest 20 assignments, newest first;
   - `open`, `changePermitted` and `changeLabel`;
   - hand-off `candidates`: active owners, admins and members other than the coordinator.
7. **Active view filters.** `GET /v1/projects/:projectId/tasks?view=active&coordinator=mine|
   unclaimed` filters by the task's latest assignment before the limit. The cursor is sealed to
   the filter. For `mine` it is also sealed to the reader, so a cursor is refused on another
   filter, on the unfiltered view or for another person. Active rows carry
   `Task.coordinator`, which is null when unclaimed and absent on other views.
8. **UI.**
   - The project's Active tasks section gets All / Mine / Unclaimed links and shows each
     row's responsible person.
   - Unclaimed rows get **Take responsibility** for writers.
   - The task page gets a **Responsible person** section with **Take responsibility**,
     **Hand off** (a dialog listing the candidates), recent history, and a note that it
     grants no review or run permission.

## Consequences

- Who is moving a task forward is now visible and filterable. Claiming never invalidates an
  approved run authorization and never starts a run.
- Each Active page row runs one subquery for the latest assignment, served by an index on
  `(tenant_id, task_id, revision DESC)`. State counts stay unsplit by coordinator, so a
  filtered list shows no count.
- There is no explicit "release" action. Responsibility moves by hand-off or by someone taking
  the task. Accepting or cancelling the task closes coordination.
