# ADR-0191: Start the chosen Next task without a repository

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api (work, projects), contracts, web
- **Amends:** ADR-0182 (Next task readiness), ADR-0187 (Next task through setup)
- **Requirements:** WORK-002, RUN-013
- **Decision maker:** founder (pre-approved implementation, 2026-11-29)

## Context

A founder can choose a design or investigation task as the project's Next task. Such a task names
no repository. The Next task panel then said only "Open the task", and Home and the coding
checklist went back to scanning for other coding work. The runtime can already preview any
employee against that exact task (`RunPreview`, RUN-013). Its effective tools, limits, worker
pool and blockers do not depend on a repository.

`not_coding` also covered a task that names a repository of another project's application. That
task is not repository-free: its repository is real, but it is outside the project.

## Decision

### 1. Readiness of a chosen task without a repository

- `ProjectNextTaskReadiness.kind: not_coding` now means the task names no repository at all. It
  carries `employee` (optional, nullable):
  - `searched: false`: only offered, with `findLabel` "Find an employee for this task". No preview
    has run.
  - `searched: true`: the employee check has run. `match` (`RepositoryFreePair` plus
    `startPermitted`, `startLabel`) names the eligible employee, its worker pool, model routes,
    effective tools, limits and policy version, and the start opens its run preview on the task
    page. Otherwise `best` names the closest employee, its blockers and the control that resolves
    the first one. When both are null, there is no candidate (`candidates` 0) or no employee
    could be judged within the bound.
- `GET /v1/projects/:projectId/next-task?find=employee` (`ProjectNextTaskQuery.find`, a closed
  value) runs the check. A continuation (`?cursor=`) implies it.
- The check is the ADR-0187 scan (`findPair`) over the company's active employees with a model
  route, whatever their tools. The order is the assignee, then employees whose routes the policy
  allows, then the rest. A pair counts as runnable when the ordinary preview is ready. No coding
  tool is required (`findPair`'s new `coding` argument is false only here). Employee blockers
  (an offline or revoked pool, a paused employee, an exhausted limit) skip that employee, and
  skips are revalidated on continuation as in ADR-0182.
- Precedence is unchanged above it. An active run authorization is `authorized` and gets no
  check, even with `find`. A task that names a repository of the project keeps the coding check,
  and `find` changes nothing there.

### 2. A repository outside the project

- A task naming a repository of another project's application is a new kind,
  `repository_outside_project`. It never enters the repository-free path.
- `find=employee` on it is 409 `next_task_repository_outside_project`. Nothing is previewed.
- The checklist's `CodingSetupNextTask.notFollowed` gains `repository_outside_project`, so Home
  and the checklist can tell this case apart from `not_coding`.

### 3. Binding the continuation

- The cursor is sealed in the Next task scope, which names the tenant, project and reader
  (ADR-0187). The signed position carries the chosen task (`nt`) and the choice version (`nv`).
- Another reader or project, or an altered cursor, is 400 `invalid_cursor`. Another tenant's
  project is 404 before the cursor is read.
- A cursor for an earlier choice or version restarts the check on the current choice
  (`restarted`).
- The scan fingerprint basis is `repository-free policy vN`, separate from the coding check's
  `policy vN`. A cursor from one check restarts the other.

### 4. Web

- **Project Next task panel.** A repository-free choice offers **Find an employee for this task**
  (`?nextFind=employee`). Once found, the panel shows the employee, its worker, tools, model
  routes and limits, and the start that opens the task page's run preview. The run starts only
  from that page's confirmation. A blocked result shows the actual blockers, the remedy, **Check
  more employees** and that employee's run preview. A refused find or continuation reads the
  Next task again.
- **Home.** When the checklist reports `notFollowed: not_coding`, Home names the Next task and
  offers **Find an employee for this task**, which opens the panel's check. A delivery attempt
  underway keeps precedence (`notFollowed: delivery`), so Home keeps the review. The coding
  checklist stays for repository setup.

### 5. Read-only

Offering, finding and continuing only preview. They create no run, run authorization, spend
reservation or pool job, and they change no task version. A run starts only through
`POST /v1/tasks/:taskId/runs`, which re-checks everything.

## Consequences

- A design or investigation task can be started from the Next task with any employee the
  ordinary preview allows, without connecting a repository.
- Older clients reading `not_coding` without `employee` still render "Open the task".
- No migration.

## Tests

`integration/next-task-repository-free.api.test.ts`:

- A repository-free choice is offered and not previewed. Asked, it shows Rae with tools, routes
  and limits equal to the ordinary run preview. `find=all` is 400, and another tenant is 404.
- A pending run authorization stays `authorized`, with no check.
- A task naming another project's repository is `repository_outside_project`, `find` on it is
  409 `next_task_repository_outside_project`, and the checklist says so.
- With eight employees on offline pools, the first page is blocked on `pool_offline` with its
  remedy. The ninth employee is found on continuation. Another reader, another project, another
  tenant (404) and an altered cursor are refused.
- A teammate's change of the choice between pages restarts the check on the new choice. Choosing
  the first task again also restarts it (new version).
- A coding delivery already in review keeps the checklist's and Home's review. The panel still
  finds the employee.
- Browsing creates zero runs, authorizations, reservations and pool jobs. Only the explicit start
  creates a run.
