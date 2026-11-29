# ADR-0140: Run search by task title, and earlier periods of company changes

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api, contracts, web
- **Amends:** ADR-0052 and ADR-0095 (tenant search, identifier-only runs), ADR-0120
  (project-scoped search), ADR-0110 and ADR-0135 (company "Changes since", review marks)
- **Requirements:** WORK-001, NFR-002 (tenant isolation)

## Context

1. Runs could be found only by their exact id (ADR-0095). A founder looking for "the failed
   checkout migration yesterday" knows the task and the outcome, not the run's UUID. Several
   attempts at one task share a title, and a task can be renamed after a run pinned its brief
   (ADR-0107), so a title alone does not tell runs apart.
2. "Changes since" windows always ended at the moment of the first page. The web presets look
   back from today, at most 90 days. A founder coming back to a dormant product ran out of
   visible history while older entries still existed, and "Not reviewed by me" could not reach
   unread entries older than the longest preset.

## Decision

### Run search (project-scoped)

- `run` joins `PROJECT_SCOPED_KINDS`. With `projectId`, a text query finds runs **recorded in
  that project** (`agent_runs.project_id`, not the task's current project) whose task title
  matches. Two titles are read: the title the run pinned in `brief_snapshot`, and the task's
  current title, so a renamed task's run is found by either name. The tier is the better of
  the two (exact → prefix → contains), with LIKE metacharacters literal.
- Without `projectId`, runs stay identifier-only: a tenant-wide title query lists no runs, so
  the palette is not flooded with attempts. An exact run id still finds the run anywhere in the
  tenant (and, with `projectId`, only in its own project). A foreign id finds nothing (tenant
  filter plus RLS).
- `runState` (one of the recorded run states) is accepted only with `kind=run` and `projectId`
  (400 `validation_failed` otherwise). Project and state are part of the run query's WHERE, so
  they apply before ranking, the per-kind cap of five, LIMIT and OFFSET. The cursor scope adds
  `runState` to the project scope, so a cursor does not continue another project, state, kind or
  query (400 `invalid_cursor`). Order: tier, then the run's time (`ended_at`, else
  `started_at`, else `created_at`) descending, then id descending, so equal times page
  deterministically.
- Each run result carries `run`: recorded `state` and `outcome`, `taskId`, the task's current
  `taskTitle`, `titleSource` (`brief` when the displayed title is the pinned brief's, `task` for
  a legacy run without one), the employee (`agentId`, `agentName`) and `queuedAt`, `startedAt`,
  `endedAt`. The result title is `Run of <title>`. The read is gated by `run.read`, as the run
  page is.
- Only titles and structured state are read. Prompts, instructions, the brief's description
  and criteria, tool arguments, run output and workspace contents are never matched. A test
  places a marker word in a run's output and in its pinned brief's description and criteria,
  and the search does not find it.
- No index and no migration: the search runs inside one project under a 2 s statement timeout,
  joined through the existing composite keys.

### Earlier periods of company changes

- `GET …/changes` takes an optional `until` on the first page: the inclusive upper bound of an
  earlier period. It is refused (400 `validation_failed`) when it is in the future, not after
  `since`, or more than `CHANGES_MAX_WINDOW_DAYS` (90) after it. Without `until` the first page
  ends now, as before. The window stays `(since, until]`, so adjacent periods `(a, b]` and
  `(b, c]` share no entry: an entry exactly on `b` belongs to the earlier one.
- Keyset paging inside the window is unchanged. The requested `until` is added to the cursor
  scope, and to the review token scope (`ChangeReviewCreate.until`), only when it is given.
  Existing cursors and tokens for windows that end now keep their form. A cursor or token
  replayed with another end, no end, another reader, view or project filter is refused (400
  `invalid_cursor`).
- Marking stays per entry (ADR-0135). Only the entries a page returned are marked. A row
  committed late with a time inside an earlier period has no mark, so it appears unreviewed
  when that period is reopened.
- Web: below every page, **Previous period** links to the period of the same length just
  before this window, at most 90 days, showing its dates. In an earlier period, **Next period**
  moves forward, or **Back to the latest changes** when the next period would reach now. The
  review form sends the page's `until`. A period the API refuses shows a notice with a link
  back to the preset window.

## Consequences

- A founder can find a run by its task title and outcome inside a project, and can tell
  attempts, renamed tasks and legacy runs apart without opening each one.
- History older than 90 days is readable period by period, with the same project and review
  filters. No new state is stored.
- Run search by text depends on the project scope. A tenant-wide "find my failed runs" stays
  out of scope until the palette can show it without drowning other kinds.
