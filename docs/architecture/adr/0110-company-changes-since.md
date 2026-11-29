# ADR-0110: Company "Changes since"

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, contracts, database, web
- **Amends:** ADR-0030 (project timeline), ADR-0051 (one work queue)
- **Requirements:** WORK-001, NFR-002 (tenant isolation), PRD §18 (real observed states only)

## Context

My Work (the work queue, ADR-0051) answers "what needs me now?". It shows only what is still
open, so a founder back after a day away cannot see what a teammate accepted, what an AI
employee sent to review, or which run failed and was recovered: once handled, those items leave
the queue. The project timeline (ADR-0030) has most of these records, but only one project at a
time, newest first, as flat summaries, and its cursor has no upper bound, so a change recorded
while someone pages shifts what they read.

## Decision

- `GET /v1/companies/:companyId/changes?since=…[&project=…][&cursor=…][&limit=…]`
  (`project.read`, every role) returns the company's changes in the window `(since, until]`,
  **oldest first**. Nothing is stored: every read merges the existing records:
  - task transitions (from, to, actor, recorded reason);
  - run state events: a person queueing a run (`run_queued`) and the run's single terminal event
    (`run_outcome`) with the run's recorded outcome (`completed_unverified`, `failed`,
    `cancelled`, `budget_exhausted`, `dispatch_failed`) and failure reason. A person's
    acceptance of the task is a separate `task_transition` entry; a run outcome is never shown
    as an acceptance;
  - pull requests opened and their observed CI check evidence;
  - design reviews of the projects' briefs;
  - capability decisions on requests one of the projects makes or serves.
- Every entry carries its stable source (`source: {type, id}`: `task_transition`, `run_event`,
  `pull_request`, `evidence_record`, `design_review`, `capability_decision`), the project, the
  task it belongs to (null for design reviews and capability decisions), the subject it links
  to, and a typed `detail` per kind. Recorded reasons and failure text are untrusted and are
  rendered as plain text.
- **Scope.** Every source query is limited to the company's projects visible under RLS (the
  tenant's projects of that company), or to the `project` ids chosen (repeat the parameter,
  at most 50). A chosen id that is not a project of this company is 404, so the filter cannot
  probe other companies. A capability decision is one row however many of its projects are in
  view: `project` is the requesting project and `counterpartProject` the provider.
- **Consistency.** The first page fixes the upper bound `until` (the database's `now()`,
  truncated to the millisecond) and returns `window: {since, until}`. `nextCursor` is sealed
  with the cursor HMAC key (`CursorCodec.seal`) and carries `until` and the last
  `(at, source type, id)`; it is bound to the tenant, company, `since` and the sorted project
  filter, so it cannot be replayed under another company, window or filter (400
  `invalid_cursor`). Ordering is `(at, source type, id)`, total and deterministic, so equal
  timestamps across projects page without gaps or duplicates, and a change recorded after the
  first page (later `created_at`) stays out of that session; a new session shows it.
  A row written by a transaction that began before `until` but committed after a page passed
  its position is not seen by that session; the next session shows it.
- **Window.** `since` must be before `until` and at most 90 days earlier (400
  `validation_failed`). The web offers 12 hours to 30 days, default 24 hours.
- **Index.** Migration 0096 adds `(tenant_id, company_id, created_at, id)` indexes on
  `task_transitions`, the run-state subset of `run_events` and `capability_decisions`, so a
  window does not scan a tenant's whole history. No data changes.
- **Web.** A company section "Changes since" (`/t/:tenant/c/:company/changes`, in the rail and
  the command palette): a window select and project checkboxes (GET form), one table grouped
  under the task (or brief, or request) each entry concerns, each entry linking to its source
  (task, run, pull request on the task's evidence tab, design brief, request), who acted and
  when; colour only for outcomes (run outcome, checks, approval). Phones fold Who and When into
  a muted second line. A cursor from an earlier window or filter shows a notice and a link to
  start the window again. When the home "Needs attention" list is empty it links to each
  company's catch-up.

## Consequences

- A founder sees a failed run, its recovery and the acceptance in sequence after My Work has
  emptied, across projects, from the records themselves.
- The timeline endpoint is unchanged; the two read the same sources.
- Pull-request observations are as recorded (opened, CI check evidence); merges, closes and
  reopens observed later are separate entries since ADR-0116.

## Verification

`tests/integration/company-changes.api.test.ts`: failed run, recovery and acceptance in order
while the work queue holds nothing for them (run outcome and acceptance distinct); equal
timestamps across projects (deterministic order, walking one and three at a time equals one
read); a change arriving between pages stays out of the session and appears in a new one; a
capability decision between two projects appears once under every filter; an empty window and
an empty project; a second company in the same tenant kept apart (its project as filter 404,
its cursor 400); cursor bound to window and filter; window validation; other tenant 404,
suspended member 404, unauthenticated 401, auditor read.
