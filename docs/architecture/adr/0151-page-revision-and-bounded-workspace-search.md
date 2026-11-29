# ADR-0151: A file revision with a bounded read page, and a bounded literal workspace search

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** worker, agent-runtime, database, domain, web
- **Amends:** ADR-0136 (bounded reads), ADR-0147 (targeted edit), ADR-0127 (working copy from
  durable records), ADR-0132 (version-sensitive pool jobs), ADR-0137 (structured refusals)
- **Requirements:** RUN-005, RUN-006, RUN-012, NFR-002

## Context

1. `workspace_edit` names the file revision it was made against. Only a read whose page held the
   whole file gave that revision, and a page is at most 65,536 bytes while an edit accepts files
   up to 200,000 bytes. An agent that had already found the line it needed had to send the whole
   file through the conversation to edit it.
2. The page decoder dropped a leading UTF-8 byte-order mark and computed `end` (and the
   continuation) from the shorter decoded text: a 4-byte input decoded to 1 byte of content, and
   a BOM-only file failed with "a page did not advance".
3. A founder asks for a change by naming a field, an error message or a function. The agent
   could only list directories and read files to find where it is.

## Decision

### Revision with a bounded page

- `workspace_read` takes `revision: true` with `maxBytes` or `cursor` where the run offers it.
  The page then carries `revision`: the SHA-256 of the file's actual bytes (`sha256:<hex>`),
  computed by the executor from the same bytes, read through the same open file, as the page
  (so bound to the same run, path and committed state). Hashing is bounded by the edit limit
  (`MAX_FILE_BYTES`): a larger file is never hashed and its revision is `null`.
- The edit is unchanged: its revision check (stale revision refused before anything is written)
  is the same one; `start` is the byte offset a search match gives.
- The decoder keeps a leading BOM as content (`ignoreBOM`), so `end`, `size` and the
  continuation are exact byte offsets of the stored file (BOM included), and whole-file page
  revisions hash the right bytes.
- Offered with the edit, decided once when the run starts: hosted always; a private pool when a
  worker at `aicos-private-worker/0.8.0` or later was online. Recorded as
  `RUN_STARTED.offeredFeatures: ["read_revision"]`; the model then gets the `workspace_read`
  spec with the `revision` parameter (`WORKSPACE_READ_REVISION_SPEC`). Not offered: the call is
  refused as a tool error naming the whole-file read.
- Private pools: the job carries `readRevision: true` (strict input; feature `read_revision`).
  The platform accepts the page only with a revision exactly when asked (a digest for a file up
  to 200,000 bytes, `null` above), the content's own digest for a whole-file page, and, where
  the run's records hold the file's content, exactly that content's bytes and digest.

### `workspace_search`

- A read-only tool authorized by the `workspace_read` grant (`WORKSPACE_SEARCH_GRANT`) and
  offered, like the edit, only where the executor implements it (hosted; a pool with a 0.8.0
  worker online at run start), recorded in `RUN_STARTED.offeredTools`. Arguments: `literal`
  (exact, case-sensitive, 1–200 bytes, no NUL), optional directory `path`, `cursor`.
- It searches exactly the files `workspace_list` gives (blocked directories and symlinks
  excluded, sorted), with the read path and symlink rules, in the run's committed working copy
  (`ensureWorkspace`: rebuilt from the records when lost, so results are identical after
  recovery). Files are read in 64 KiB chunks with an overlap of the literal's length, so a
  match spanning chunks is found once. A file that is not UTF-8 text or holds NUL is skipped
  from the first chunk that shows it (`binaryFiles`).
- Each call is bounded independently, also with zero matches: 4,000,000 bytes scanned, 2,000
  files opened, 50 matches, 32,768 bytes of encoded match output. Each match gives `path`,
  byte `start` and an `excerpt` (its line, at most 80 bytes each side). The result says whether
  the search was `exhaustive`; otherwise `nextCursor` (`ws1:`) continues it, bound to the run,
  directory, literal digest, committed state and position: a write in between, another run's,
  directory's or literal's cursor is refused (`stale_cursor`, ADR-0137).
- `TOOL_SUCCEEDED` records the directory, the literal's digest and the counts, never the literal
  or excerpts. A refused search is a structured refusal (ADR-0137).
- Private pools: `workspace_tool` named `workspace_search` (feature `workspace_search`,
  operation `workspace_search`), answered `searched`. The platform checks the literal, directory
  and cursor before the job, and the page after it (directory, order after the cursor, bounds,
  excerpts holding the literal, a continuation bound to this search exactly when not
  exhaustive, and matches in files whose content the records hold at that content's literal).

### Version gating

- Migration 0134 adds the job features `read_revision` and `workspace_search` to the generated
  `pool_jobs.needs`, the operation `workspace_search`, and both features to
  `auth.worker_pool_lease`'s list. A known-older worker passes such a job over: it is never
  leased to it and consumes no attempt. `POOL_JOB_FEATURE_RELEASES` gives both 0.8.0, and the
  private worker reports `aicos-private-worker/0.8.0`. A worker that still refuses the input (an
  unrecognized version) makes a tool error, not a failed run.

## Consequences

- An exact edit of a large file needs one 64-byte page and, for repeated text, one search.
- Runs started before this change have no `offeredFeatures` and keep their offers; workflow code
  is unchanged (the tool executes inside the existing `runTool` and pool record activities).
- Web: the worker pools page names the `workspace_search` operation.

## Verification

- `apps/worker/src/workspace-search.test.ts`, `read-window.test.ts` (BOM, page boundaries,
  revision checks), `packages/domain/src/pools.test.ts`.
- `tests/integration/workspace-search-and-page-revision.api.test.ts` (hosted, 0.8.0 pool with a
  restart on a fresh disk, 0.7.0 pool, a pool with an old and a new worker; published bytes).
