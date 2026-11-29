# ADR-0108: The next task after a cancelled first attempt, and the project requirement picker

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, contracts, web
- **Amends:** ADR-0094 (first deliverable), ADR-0098 / ADR-0106 (first-run pair scan), ADR-0103
  (plans against requirements), ADR-0105 (requirements in search)
- **Requirements:** NFR-002 (tenant isolation), RUN-013, WORK-004

## Context

**Cancelled first attempt.** Once any coding run existed, the first-run checklist stopped
searching for a runnable pair (steps 7–8 were judged on the first run), while its delivery steps
chose the task to follow among coding-run tasks that were not cancelled. A founder who cancelled
their only attempted task was told the project "needs the first coding run", although one had
happened, and no step offered the ready task that could start next.

**Requirement picker.** Requirement keys are project-local. The plan form loaded each linked
project's first 500 requirements and kept the agreed ones in the browser, so an agreed requirement
after 500 earlier records could be found by tenant search yet never selected; a failed list
request looked like "no requirements"; and the tenant search could only return a key from every
project at once.

## Decision

**Three distinct records in the checklist.** `firstCodingRun` (the project's first coding run,
kept as history whatever happened to it), `focusTaskId` (the current actionable task: the accepted
task once activated, else the latest coding run's task unless cancelled) and `activation` (the first
human acceptance, unchanged).

- Before activation and with no open attempt (a coding run exists, every coding run's task is
  cancelled), the checklist is `rescanning`: steps 7–8 are judged again by the ADR-0098 pair scan
  with its ADR-0106 bounded, signed cursor and the same order and checks. Step 9 is `todo` with the
  new action `choose_task` ("Choose the next task", `run.start`), targeting the runnable pair's task
  and employee, or the project's tasks when no pair can start; it links the first run and the
  cancelled task. Steps 10–11 wait.
- An open attempt is still followed: a queued or running replacement on another task is the focus,
  and steps 7–8 are judged on its run, naming the first attempt. An activated project never
  rescans.
- Reading the checklist stays read-only; a start re-runs every check (a dependency added after the
  preview refuses it with 409 and creates nothing).

**Project requirement search.** `GET /v1/projects/:projectId/requirement-search` (`project.read`,
404 when the project is not visible) returns one project's requirements by key (`REQ-n`, or the
bare number) or statement (exact → prefix → contains, literal LIKE), optionally one `status`, with
an empty `q` listing them newest key first. Superseded requirements are found only by exact key
unless `status=superseded` is asked for. Project and status are applied in the WHERE, before
ranking and the keyset on (tier, seq); the cursor is sealed with the cursor key and bound to tenant,
project, status and `q`, so a replay under another scope is 400 `invalid_cursor`. The tenant search
accepts the same `projectId` and `status` with `kind=requirement` only (400 otherwise), applied
before ranking and paging and bound to its cursor.

The plan form uses this endpoint for the selected project only (`status=agreed`, pages of 20), with
distinct loading, empty, no-match and retryable load-error states. Choosing another project clears
the selection. Draft creation and application keep their server-side checks, so a requirement
superseded after selection is refused (409 `plan_requirement_unavailable`).

## Consequences

- No migration: the checklist derives everything on read; the search uses the existing
  `(tenant_id, project_id, seq)` unique index.
- Contract additions are optional fields and one enum value (`choose_task`); a client from before
  this ADR must handle an unknown action kind by showing its label.
