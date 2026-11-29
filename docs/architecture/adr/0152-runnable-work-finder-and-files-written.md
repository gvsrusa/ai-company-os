# ADR-0152: Find runnable work after the first deliverable, and the files a run wrote

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api, contracts, web
- **Amends:** ADR-0098 (first-run pair scan), ADR-0106 (scan continuation), ADR-0138 (Home
  first deliverable), ADR-0149 (paged run evidence)
- **Requirements:** RUN-005 (execution trace), RUN-013 (first coding run), WORK-002, NFR-002
  (tenant isolation)

## Context

1. Home stops offering the first-deliverable setup once a project has a human acceptance
   (ADR-0138), and the checklist stops scanning for a pair once a coding run is followed
   (ADR-0094). After that, a founder had to open ready tasks one at a time to learn which AI
   employee could start one.
2. A failed run can leave useful work before it opens a pull request. The inspector located
   tests, conflicts and the terminal event across the timeline (ADR-0149), but file changes had
   to be reconstructed from individual tool events.

## Decision

### Find runnable work

- New `GET /v1/projects/:projectId/runnable-work` (`RunnableWork`, `project.read`, optional
  `?cursor=`). It runs the first-run pair scan (`CodingSetupService.findPair`, ADR-0098) and the
  authoritative `previewRun` over the project's **ready coding tasks** only: state `ready`,
  naming a repository of an application the project owns, and without an active unexpired run
  authorization (that starts the task itself when its dependencies clear, ADR-0056; such tasks
  are listed in `authorized`, not scanned). Tasks on a verified repository with a usable
  connection go first; employees per task in the checklist's order (assignee, policy-allowed,
  rest), active employees with `workspace_write` and a model route only.
- Answer: `runnable` with `match` (task with version, employee, the task's repository now, worker
  pool, routes, effective tools; `startPermitted` from `run.start`), or `blocked` with `best`
  (fewest blockers, the blocking reasons and the checklist's `remedy` control, permission
  labelled), or `none` with `emptyReason` (`no_repository`, `no_ready_task`,
  `no_coding_employee`). `scan` reports candidates, judged, checked, evaluated, `complete`,
  `continued`, `restarted` and a `cursor`: incomplete with a cursor means more pairs remain;
  complete means every pair was judged.
- The cursor is the ADR-0106 signed scan position under its own scope
  (`runnable-work\n<tenant>\n<project>`), so neither a checklist cursor nor another project's
  fits (400 `invalid_cursor`); a changed candidate sequence (assignment, task, employee, policy)
  restarts from the first pair.
- Reading or continuing creates no run, intent or reservation. The web links to the task page
  with `?agent=&repo=` (the populated run preview); the start endpoint re-checks the task, the
  employee, its pool and `expectedRepositoryId` on submit (412 for a changed repository, 409 for
  a revoked pool). An auditor sees the evidence and a "who can start" label, never a start.
- Web: a **Find runnable work** section on the project Tasks tab once the checklist no longer
  looks for a pair (activation, or a coding run being followed), read only when asked
  (`?find=1`, continued with `findCursor`; a refused cursor starts a fresh scan).

### Files written

- New `GET /v1/agent-runs/:runId/files` (`RunFilesWritten`, `run.read`, optional `?upTo=`): one
  row per path from successful `workspace_write` and `workspace_edit` events in sequence order,
  folded as of `upTo` (default: the run's last recorded event; the inspector passes the
  `lastSeq` its evidence read saw). Each row: latest version, `versionCount` and the earlier
  versions (newest first, at most 50 per path; at most 500 paths, `truncated`).
- A version links its artifact only when the artifact is this run's own (joined on
  `run_id` and tenant) and both the stored digest and the SHA-256 of the stored bytes (computed
  in PostgreSQL) equal the recorded digest: `available`. Otherwise it stays listed, `missing`
  (no artifact of this run, or an unreadable id) or `mismatch`, with the edit's recorded byte
  count where it has one.
- `tested` / `published` are set only when a pre-publication `SANDBOX_EXECUTED` or `PR_OPENED`
  names a `revision` equal to the revision recomputed from the base commit
  (`WORKSPACE_PREPARED.baseSha`) and the verified digests of every path's version before that
  event (the worker's `workspaceRevision` over the same bytes). Any unverifiable version in the
  state means no label.
- Each version carries its `RunEventPlace` (position and `pageAfter`), computed in one windowed
  query. Nothing calls the worker, a pool, Temporal or GitHub.
- Web: **Files written** in the run inspector, one table row per path (path opens the latest
  artifact as plain text through `/artifact/…`), latest event link, size, test/publication
  status; earlier versions in a disclosure. Phone folds secondary columns under the path.

No migration.

## Consequences

- The runnable-work scan costs at most the ADR-0098 bound (8 previews over 5 tasks) per read.
- A path's earlier versions beyond 50 are counted but not listed.
- Labels rely on the recorded revision; a run recorded before revisions were kept shows none.
