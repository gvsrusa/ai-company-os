# ADR-0127: Working copy from durable records, clean-copy verification, paged workspace listing

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** worker, agent-runtime, domain
- **Amends:** ADR-0074 (pre-publication report), ADR-0122 (verified publication, revision),
  ADR-0123 (required private worker release), ADR-0046 (pool job contract)
- **Requirements:** LIF-003, RUN-002, RUN-004, RUN-012, NFR-003 (idempotent effects), PRD §18

## Context

1. **The hosted worker trusted any existing run directory.** `ensureWorkspace` returned as soon
   as `workspaceDir(runId)` existed. Extraction ran in place (`rm`, `mkdir`, `tar -x`), so a
   crash during it left a partial directory that later counted as recovered.
2. **A write reached disk before its record.** `workspace_write` wrote the file, then stored
   the artifact and its `TOOL_SUCCEEDED` event in the same transaction. A crash or rollback
   between the two left an overwrite that the run never recorded.
3. **Publication mixed records and disk.** Hosted and pool publication took the changed
   _paths_ from committed events but read their _contents_ from the working copy, and ran the
   final tests on the whole working directory. An unrecorded overwrite, or an extra file (for
   example a test that changes the result), could reach the tested tree, the pull request and
   the evidence. A missing artifact was skipped silently, because the inner join dropped it.
4. **`workspace_list` cut off at 500 paths during traversal, then sorted.** The response (and
   the strict pool contract) had no continuation and did not say that files were left out. An
   agent looking for a test or an entry point could conclude it did not exist.

## Decision

### 1. The source of truth is the base commit plus the recorded writes

- The committed workspace **state** is a hash chain: `initialState(baseSha)`, then
  `nextState(state, path, contentSha)` for every `TOOL_SUCCEEDED` `workspace_write` in event
  order (normalized path and the recorded `sha256`). Both executors compute it the same way
  (`apps/worker/src/working-copy.ts`). It changes with every recorded write, and two writes to
  one path are both in it. The last write to a path wins in the tree.
- A working copy is trusted only when its **sidecar** (`<runId>.state.json` beside the
  directory, written atomically, outside the model's reach) says it holds exactly that state. A
  write first validates its path and content, then marks itself **pending** in the sidecar (with
  the state it would produce), and only then touches disk. On the next use, a pending write that
  the run has recorded becomes current. One that the run has not recorded makes the copy
  uncertain, as do a missing or unreadable sidecar, a directory from before this change, and a
  partial extraction.
- An uncertain copy is **rebuilt**. The rebuild extracts the base archive and replays every
  recorded write from its artifact into a fresh `<runId>.build-<uuid>` directory. The directory
  is exposed (renamed into place, then the sidecar written) only once the build is complete, so
  an interrupted extraction is never used. Leftover build and verification directories are
  removed. The rebuilt state must equal the recorded state.
- The base archive is cached as `<runId>.base-<sha>.tgz` (written atomically). On the hosted
  worker the cached copy is used only when it matches the `tarballSha256` recorded with
  `WORKSPACE_PREPARED`. Otherwise it is downloaded again at the recorded commit.
- **Artifacts are verified.** `recordedWrites` left-joins each write's artifact for the same
  run. If the artifact is missing, or its bytes, its stored digest and the event's digest
  disagree, the run fails non-retryably with `WorkspaceRecordInvalid` ("… so nothing was tested
  or published"). This happens before any test, branch, pull request or report, on both
  executors: in hosted publication, in the pool publish plan and in any rebuild.

### 2. Final verification runs in a clean copy, built from the same inputs as the publication

- Hosted: `publishChanges` takes the final files from the verified records (`finalFiles`),
  derives the ADR-0122 `revision` from them, builds `<runId>.verify-<uuid>` from the base archive
  plus exactly those files, checks that the copy holds them, runs the test profile there and
  removes it. The working copy is not read. `SANDBOX_EXECUTED` records
  `verifiedIn: 'clean_copy'`.
- Pool: `PoolPublishInput.files` (new, strict) carries the final content of every changed path
  from the platform's verified records, and `paths` must equal its paths. The pool builds the
  same clean copy from its own base archive (cached at preparation, or downloaded with its own
  token), tests there, publishes exactly `files` and returns the `revision` of those files. The
  platform requires that revision for a clean-copy publication and checks it against the files
  it sent and against its own records. An older platform that sends no `files` gets the previous
  behaviour.

### 3. Pool working copies are checked against the platform's state

- Every `workspace_tool` / `run_tests` job carries `workspaceState` (new, strict). The pool
  answers `lost` unless its copy holds exactly that state, including the pending-write rule
  above. The platform then sends `prepare_workspace` with the recorded writes (the existing
  `withWorkingCopy` path), and the pool materializes the copy freshly. A second `lost` fails the
  step visibly.

### 4. Paged, deterministic `workspace_list`

- The walker never stops part-way. It collects every eligible path (blocked metadata
  directories and symbolic links excluded, as before), sorts them by UTF-16 code units, and
  then takes the page. A directory with more than 50,000 files is refused with a message to list
  a subdirectory, never truncated.
- A page holds at most 500 paths. The model receives `{ path, files, total, complete,
nextCursor }`. `nextCursor` (`wl1:` + base64url of run id, normalized directory, committed
  state and last path) continues the listing. It is refused, as a tool error that tells the
  model to start a fresh listing, when it belongs to another run, continues another directory, or
  was issued before a write (the state changed). Each page is one tool call and counts against
  the run's tool-call limit. Path restrictions are unchanged.
- The tool definition documents `cursor` and the completeness fields.
- Pool response: `listed` gains `total` and `next`. The platform asks for them by sending
  `workspaceState`. It refuses a `listed` answer without them ("no completeness or
  continuation"), so an unpaged listing is never shown as complete. It also re-checks the page:
  sorted and unique, inside the directory, after the cursor, at most one page, and a
  continuation bound to this run, directory and state that follows the page.

### 5. Negotiation and the required private worker release

- Strict pool inputs are the negotiation, as in ADR-0119. A worker released before this change
  refuses `workspaceState` and `files` as unknown keys before doing anything. The platform names
  that refusal `PoolWorkerOutdated` ("pool_worker_outdated: … upgrade the private worker
  (aicos-private-worker/0.4.0 or later)") instead of a generic input failure.
- The private worker reports `aicos-private-worker/0.4.0`, and `PRIVATE_WORKER_REQUIRED_VERSION`
  becomes `0.4.0` (ADR-0123). A pool whose workers report 0.3.x is now shown as outdated
  before a run starts. A newer pool still serves an older platform: without `workspaceState` it
  returns the first sorted page in the old shape, and without `files` it publishes as before.

## Consequences

- A crash at any point (mid-extraction, between a write's disk change and its commit, after
  drift in the working copy) cannot change what is tested, published or recorded as evidence.
  The tested tree, the pull request tree and the evidence revision come from one input: the base
  commit plus the verified recorded writes.
- Publication downloads the base archive at most once more per run (when the cache is missing
  or does not match) and builds one extra directory per publication attempt.
- A publish job now carries file contents, so it is bounded by the existing 1 MB pool job cap,
  like the rebuild job that already carried them (`PoolJobTooLarge` when exceeded).
- Workflows are unchanged (no new activity or sequence numbers), so histories replay as
  recorded.
- No migration, API endpoint or UI change.

## Verification

- `apps/worker/src/working-copy.test.ts` (real temporary repositories and tar archives): 1,204
  nested files paged completely (each path once, the needed file on the final page, excluded
  entries absent, deterministic), a subdirectory, exactly 500 files, an empty directory, path
  restrictions, cursors from another run, after a write, forged or for another directory, the
  pool-page checks, materialization with two writes to one path, an interrupted extraction and
  a corrupt archive, a pending write that never committed, and a clean copy that excludes drift
  and an extra file.
- `apps/worker/src/pool-working-copy.test.ts`: the pool's own activities. A listing of more
  than 500 files, the legacy shape for an older platform, an unrecorded write reported `lost`
  until it is rebuilt, a stale cursor after a write, and the strict contracts.
- `tests/integration/working-copy-recovery.api.test.ts` (real PostgreSQL, Keycloak, Temporal,
  git fixtures and the Docker sandbox; hosted and pool). An interrupted extraction, an
  uncommitted overwrite, drift and an extra failing test never reach the tested tree, the
  published tree (exact file list and content), `PR_OPENED` or the evidence. A missing (hosted)
  or corrupt (pool) artifact leaves no report, branch, pull request or evidence. 1,101 files are
  listed over three pages on both executors. A cursor after a write and one from another run are
  refused. An older pool input yields `PoolWorkerOutdated`, and an unpaged answer is refused.
