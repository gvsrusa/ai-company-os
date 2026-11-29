# ADR-0166: Start from an earlier attempt; knowledge changed since the reviewed run

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api, contracts, web
- **Amends:** ADR-0161 (start from an unpublished attempt), ADR-0160 (knowledge receipts),
  ADR-0113 (brief of the selected review run)
- **Requirements:** RUN-004 (durable runs), KNW-003 / KNW-009 (provenance and freshness),
  NFR-002 (tenant isolation)

## Context

ADR-0161 lets a fresh run start from the final files of an unpublished attempt, but the task
page only inspected the latest attempt. One more attempt that failed before writing anything
hid the recovery of an earlier attempt that had useful files, although the API already accepted
any eligible attempt of the task.

ADR-0160 records which knowledge versions each run received. A reviewer deciding whether to
accept a task could still miss that a version the run was given was superseded or invalidated
after the run retrieved it.

## Decision

### Choose an earlier attempt

1. **`GET /v1/tasks/:taskId/file-start-attempts?cursor=&limit=`** (`run.read`,
   `FileStartAttemptsQuery` → `FileStartAttempts`): the task's runs, newest first, keyset-paged on
   `(created_at µs, id)` (default 5, at most 10 per page because each row verifies its stored
   artifacts). Each row is resolved by the start's own resolver (`resolveSource`, ADR-0161):
   eligible or the refusal code and text, terminal event type, base commit, final changed-file
   count and bytes, last recorded test, and whether it is the task's latest run. The manifest
   digest is deliberately not listed (the start pins a fresh resolution). A task of another
   tenant is 404; nothing is written.
2. **Resolve on demand.** Picking an attempt in the start dialog reads
   `GET /v1/agent-runs/:runId/file-start` again for that run (and checks it is a run of this
   task). The start is disabled while it is checked; a refusal is shown in place and nothing
   else is substituted (never the latest attempt, never a clean start). Only that answer's run
   id, terminal sequence and manifest digest go to the existing start endpoint.
3. **Start unchanged.** `POST /v1/tasks/:taskId/runs` with `startFrom` keeps every ADR-0161
   check: task lock, re-resolution, artifact ownership and digest verification, repository
   check, private-pool job size, rework-continuation exclusion, 404 for another task's attempt,
   412 for a stale pin. Two tabs starting from different attempts are ordered by the task lock
   and the one-live-run index: one run.
4. **Web.** The start dialog (both **Start a run** and **Start from these files**) of a coding
   task with an ended attempt has **Choose an earlier attempt**: a radio list, newest first, with
   **Show older attempts**, ineligible attempts disabled with their refusal, and **Start clean
   instead** to drop the choice. The run preview is checked for the chosen source.

### Knowledge changed since this run

5. **`GET /v1/agent-runs/:runId/knowledge-changes`** (`run.read` → `RunKnowledgeChanges`):
   from the run's committed receipts only, each item version it received that is now
   `superseded` or `invalidated`, once per version (count of receipts, first/last retrieval,
   freshness at the latest one, and up to 20 retrievals with their run inspector places), with
   the correction: the direct successor and the lineage's latest version, or the invalidation
   time and reason. At most 50 versions (`total` counts them all). The ADR-0160 lineage rule is
   applied before any row or count: a version is included only when it and every successor up to
   the head are readable by the reader, so a restricted successor hides the whole entry from a
   member or auditor. `searches` / `unrecordedSearches` / `unrecorded` label knowledge_search
   calls recorded before receipts existed (unknown, not "no change").
6. **Web.** The task page's Accept work and Request rework forms show **Knowledge changed since
   this run** for the run selected in them (it follows the run select like ADR-0113's brief,
   keyed by run so a late answer never replaces the selected run's). At review, the decide panel
   says when the latest run's knowledge changed. Each entry names the returned version, its
   correction and links to every retrieval. The text says a receipt records what the tool
   returned, not that the model relied on it; the notice changes neither the task nor the
   decision and does not invalidate any acceptance.

## Consequences

- An earlier attempt's files are recoverable after later failed attempts, exactly as recorded.
- A listed page of attempts costs one resolver pass per row (bounded by the page size).
- Not done: run intents and plan launches still cannot pin a source; the knowledge notice is not
  shown on the run inspector (Knowledge received already shows each version's status now).
- Tests: `tests/integration/file-start-attempts.api.test.ts` (real worker, git stand-in),
  `tests/integration/knowledge-changes.api.test.ts`.
