# ADR-0165: Coding readiness of the task's repository, and Find runnable blockers

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api (runtime, work), contracts, domain, web
- **Amends:** ADR-0037 (local git repositories), ADR-0094, ADR-0098 and ADR-0144 (first-deliverable
  checklist, pair scan, Home), ADR-0152 (Find runnable work), ADR-0163 (provider-aware
  verification), WORK-001 blocker impact
- **Requirements:** RUN-013, WORK-001, WORK-002, NFR-002
- **Decision maker:** founder (pre-approved implementation, 2026-11-29)

## Context

1. **Verification is not coding readiness.** Catalog verification answers "can we inspect this
   repository?". A local git repository verifies with no connection (ADR-0163). The worker,
   however, prepares a working copy only from GitHub, through the run's recorded active
   connection and its credential (`codingTarget`). A run with workspace tools on a local, an
   unverified or a disconnected repository was accepted, dispatched and failed in the worker
   with `RepositoryNotReady`. The checklist, Home, the runnable-work finder and the run preview
   all said it could start.
2. **Two halves of the morning decision.** The company blocker view ranks what holds work up;
   Find runnable work says what an employee can start in one project. Nothing said which
   startable task would unblock the most work.

## Decision

### 1. Coding readiness is a run-readiness check

- `assessRun` (the one check shared by the preview, `createRun`, run authorizations and their
  authorized start) adds a repository check when the run's effective tools need a working copy
  (any of `WORKSPACE_TOOLS`) and the task names a repository, the worker's own condition. It
  reads the records only, in the start's transaction after the task row lock. No provider is
  called, so reading Home, the checklist, the finder or a preview calls nothing.
- New blocking reasons (`RUN_READINESS_CODES`), first one only, in this order:
  `repository_local_only` (local git: the current execution limit), `repository_unverified`,
  `repository_connection_inactive` (no connection, not a GitHub connection, or not active) and
  `repository_credential_missing`. Each carries `repository` `{id, name, provider,
applicationId, projectId}` so a surface can link to where it is fixed.
- `createRun` throws the new stable 409 `repository_not_codable` (detail = the reason message)
  before any run, dispatch or task change. A run authorization is refused the same way; an
  authorized start fails its intent with the message. The worker's check after submission stays.
- A run whose tools need no working copy (for example `task_details` only) is unaffected.
- The pair scan treats these as task blockers (every candidate employee can change code). Tasks
  on a verified GitHub repository with an active GitHub connection are scanned first (local git no
  longer counts as usable for coding). The checklist's repository steps keep describing catalog
  verification (a verified local repository stays **done**, GitHub connection **not
  applicable**); the run preview step shows the coding blocker.
- Remedies (checklist, Home, finders): local git → **Choose a GitHub repository for the task**
  (`prepare_task` on the task with the employee as `agentId`; the web opens the task with
  `?agent=`, so the task and employee stay chosen) when the project has a GitHub repository,
  else **Register a GitHub repository** on the local repository's application. Unverified →
  **Verify the repository** (its row). Inactive connection → **Verify through an active GitHub
  connection** (its row, which offers the active GitHub connections or links to Integrations).
  Missing credential → **Reconnect GitHub**.
- Task page run form: a repository reason links to its fix in a new tab, and **Check again**
  re-runs the preview with the same employee, so the task and employee are kept.

### 2. Find runnable blockers

- New `GET /v1/companies/:companyId/runnable-blockers` (`RunnableBlockers`, `project.read`,
  optional `?cursor=`). Candidates are the task blockers of `BlockerImpactService.company`, the
  same graph as the blocker view, where an edge an open capability request owns stays the
  request's. They are intersected with the ADR-0152 runnable rules: state `ready`, naming a
  repository of an application the task's own project owns, and no active unexpired run
  authorization (those are listed in `authorized`).
- Ranked by `soleBlockerTasks`, then `downstreamTasks`, then `directTasks` and title. The
  ADR-0098 pair scan (`findPair`) runs in a new collect mode: one runnable employee per task, in
  rank order, the task's other employees not judged once one passes, within the same bounds
  (8 previews over 5 tasks per page). Employees are ordered as in the checklist.
- Each item: task (with version), employee, repository, pool, routes, tools, project, the
  sole-blocked direct tasks (≤ 50 listed), direct and downstream counts, item `partial`, and
  `startPermitted`/`startLabel`. With nothing runnable on the page, `closest` is the candidate
  with the fewest blockers and its remedy. `emptyReason`: `no_blocking_task`,
  `no_ready_coding_blocker` or `no_coding_employee`.
- Continuation: the ADR-0106 signed scan position under its own scope
  (`runnable-blockers\n<tenant>\n<company>`); a changed candidate sequence restarts the scan.
  `partial` is true when the graph read hit its bound (`graphPartial`) or pairs remain unjudged.
- Reading creates no run, intent or reservation. The web links to the task page with
  `?agent=&repo=`; the start rechecks everything, so a dependency added after display is refused.
- Web: **Find runnable blockers** on the Portfolio blocker section header (`?blockers=1`, continued
  with `blockersCursor`; a refused cursor starts a fresh scan). A **Runnable blockers** table
  lists task, employee, the tasks it alone still blocks, downstream count and **Open run
  preview**. On a phone, secondary columns fold under the task.

No migration.

## Consequences

- Coding runs on local git repositories are refused up front until the worker can prepare one.
  Existing tests that started a coding run on an unverified repository now verify it first.
- A runnable-blockers page costs at most the ADR-0098 bound of previews plus one blocker-impact
  read.
