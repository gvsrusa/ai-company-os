# ADR-0156: A directory's immediate entries, and ordinary review alerts bound to their review

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** worker, agent-runtime, db, domain, api (notifications), web
- **Amends:** ADR-0127 (paged listing), ADR-0132 (version-sensitive pool jobs), ADR-0137
  (structured refusals), ADR-0151 (bounded workspace search), ADR-0098/0109 (push episodes),
  ADR-0153 (Open current action)
- **Requirements:** RUN-005, RUN-006, RUN-012, NFR-002, WORK-002

## Context

1. `workspace_list` and `workspace_search` both begin by collecting every eligible file under the
   requested directory. Above 50,000 files (`LIST_SCAN_LIMIT`) the walk is refused and the agent
   is told to name a subdirectory. An agent new to a large repository had no way to learn the
   directory names it needed to follow that instruction.
2. The push planner records the transition that opened a review as the episode of an ordinary
   `task_review` delivery (`task:<id>:<transition>`). The sender checked that identity only for
   reviewer handoffs; an ordinary review alert fell through to "current". A task that went
   through rework and entered review again with the same reviewer still had its old alert
   standing: a pending retry of it could be sent, and **Open current action** opened the new
   review from it.

## Decision

### `workspace_children`

- A read-only tool authorized by the `workspace_read` grant (`WORKSPACE_CHILDREN_GRANT`, as
  `workspace_search`) and offered only where the executor implements it: hosted always; a
  private pool when a worker at `aicos-private-worker/0.9.0` or later was online at run start.
  Recorded in `RUN_STARTED.offeredTools`. Runs started earlier keep the offers they recorded; a
  call where it is not offered is refused (`TOOL_REJECTED`) and makes no pool job.
- Arguments: optional directory `path` (default the root) and `cursor`. The directory passes the
  same path rules as every workspace path (relative, normalized, no VCS/CI metadata or
  dependencies, no symlink on the way).
- The result is one page of the directory's own entries: `name` and `type` (`directory` or
  `file`), sorted by UTF-16 code units, at most 500, with `complete` and a `wc1:` `nextCursor`
  bound to the run, the directory, the committed workspace state and the last name returned. A
  write in between, another run's or another directory's cursor is refused (`stale_cursor`).
- Enumeration streams the directory (`opendir`) and keeps only the next 501 names after the
  cursor in a bounded sorted buffer: memory is bounded by the page, not by the directory's width.
  No descendant is opened or inspected; an entry's type comes from the directory entry itself.
  Symlinks, blocked names, entries that are neither a directory nor a regular file, and names no
  workspace path would accept are left out.
- `TOOL_SUCCEEDED` records the directory and counts (entries, directories, complete), never the
  names. A refused listing is a structured refusal (ADR-0137).
- Private pools: `workspace_tool` named `workspace_children`, answered `children`. The platform
  checks the directory and cursor before the job and the page after it: the asked directory, at
  most one page of usable, unique, sorted names after the cursor, a continuation after the last
  name exactly when not complete, and, for the range of names the page covers, every entry the
  run's recorded writes imply, with its type.
- Migration 0139 adds the feature `workspace_children` to the generated `pool_jobs.needs`, the
  operation `workspace_children`, and the feature to `auth.worker_pool_lease`'s list. A
  known-older worker passes such a job over without an attempt. `POOL_JOB_FEATURE_RELEASES`
  gives it 0.9.0 and the private worker reports `aicos-private-worker/0.9.0`. A worker that still
  refuses the input makes a tool error, not a failed run.
- Web: the worker pools page names the operation.

### Ordinary review alerts

- An ordinary `task_review` delivery is current only while its recorded episode is the task's
  current transition into its state (the same predicate as failed and blocked tasks,
  `taskStateEpisode`), in addition to the subscriber's queue eligibility. The sender (first send
  and every retry) and **Open current action** use the same `episodeCurrent`, so an alert for an
  earlier review is skipped ("its episode is no longer current") and resolves to `ended`, while
  the current review's alert is sent once and resolves to the task.
- A title edit records no transition: the review and its alert stay current. A delivery's
  recorded transport attempts are kept when it is later skipped.

## Consequences

- An agent can go from "holds more than 50000 files" to a real subtree in one call per level,
  then list or search there.
- No new endpoint, contract or table for either change; the push change needs no migration.

## Verification

- `apps/worker/src/workspace-children.test.ts`: a real temporary repository of 50,001 files whose
  root walk is refused; the root page opens only the root (instrumented opener) and names the
  subtree; the literal is found there; a 1,234-entry directory across pages; empty directory;
  blocked names, symlinks, odd paths; cursor after a write, other run, other directory; the pool
  page checks.
- `tests/integration/workspace-children.api.test.ts`: hosted and 0.9.0 pool runs on a 50,001-file
  repository (refused root search and listing, root entries, wide directory pages, a write
  between pages, the subtree search, counts-only events, one checked job per listing); a 0.8.0
  pool (not offered, no job, recorded offers kept); a pool with a 0.8.0 and a 0.9.0 worker (the
  old one passes the job over with no attempt).
- `tests/integration/reviewer-handoff-push.api.test.ts`: review A, rework, review B with the same
  reviewer; a pending retry of A; a title-only edit with a retry; reassignment; suspension and
  reinstatement; another member and another tenant (404).
- `packages/domain/src/pools.test.ts`.
