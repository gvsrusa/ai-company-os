# ADR-0106: Continuing the first-run pair scan

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, contracts, web
- **Amends:** ADR-0098 (runnable first-run pair)
- **Requirements:** NFR-002 (tenant isolation), RUN-013

## Context

ADR-0098 made the first-run checklist search ready tasks and same-company AI employees with the
authoritative run preview. Each read stops after 5 tasks or 8 previews, and the alternative
task picker lists at most 20 ready tasks. Choosing a task (`?task=`) restarts the employee order
for that task. So a runnable employee ninth in a task's order, or a runnable task beyond the
first twenty, could not be reached from the checklist at all.

## Decision

- The candidates of one scan are a single deterministic sequence of task and employee pairs:
  the ADR-0098 task order (verified repositories on usable connections first, then creation
  order), and for each task its employees in ADR-0098 order (assignee, policy-allowed, rest).
- Each read stays bounded (5 tasks with a preview, 8 previews) and read-only. When it stops
  before a runnable pair and before judging every pair, `pairing.cursor` is a position to
  continue from: the index of the first pair not yet judged, the employees an employee blocker
  already ruled out, the blocked pair with the fewest blockers so far, previews run so far, and
  a fingerprint (SHA-256 of the ordered pair ids).
- The cursor is signed with the API's cursor HMAC key (`CursorCodec.seal`/`open`) and bound to
  the tenant, the project and the requested task (or the unrequested search). A cursor replayed
  in another project, for another task, altered or forged is refused with 400 `invalid_cursor`
  once the project is found and before any preview runs; another tenant gets 404 for the
  project as before.
- `GET /v1/projects/:projectId/coding-setup?cursor=` (with `task=` when the scan was for a
  chosen task) continues the scan. Pairs already judged are never previewed again. If the
  recomputed fingerprint differs (a task became ready or not, an assignment, an employee or the
  policy changed the order), the read is a fresh scan from the first pair and says so
  (`restarted: true`, and the step evidence).
- `pairing` gains `checked` (previews run in the scan so far), `judged` (pairs judged so far),
  `continued`, `restarted` and `cursor`. `complete` is true only when a runnable pair was found
  or every pair of the sequence was judged; "none can start" is reported only then. When an
  earlier page's best blocked pair has fewer blockers than this page's, it is re-previewed so
  its reasons are current (not counted as a new check); if it now passes it is shown as runnable.
- The checklist shows **Check more pairs** with the pairs judged and checked whenever
  `cursor` is present. A refused cursor in the web falls back to a fresh scan.
- Starting a run is unchanged: the start endpoint re-runs every check. A dependency added after
  the pair was found refuses the start (409) and creates no run, intent or spend reservation.

## Consequences

- Any runnable pair in the sequence is reachable in a bounded number of reads, each doing at
  most 8 previews. No migration: nothing is stored, and the cursor carries only ids the caller
  could already see.
- The fingerprint covers the ordered pairs only, not readiness details such as dependencies;
  those are re-judged by the preview on the pages that reach them and by the start itself.
