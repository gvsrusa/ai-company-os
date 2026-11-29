# ADR-0164: Revision-checked file deletion in coding runs

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** worker, agent-runtime, db, domain, api (Files written, file starts), web (run
  inspector text)
- **Amends:** ADR-0127 (committed working copy), ADR-0132 (version-sensitive pool jobs), ADR-0137
  (structured refusals), ADR-0152 (Files written), ADR-0157 (compare), ADR-0159 (guarded writes,
  compact rebuilds), ADR-0161 (start from an attempt's files)
- **Requirements:** RUN-005, RUN-006, RUN-012, NFR-002

## Context

The agent could create, replace and edit files but not remove one, so an ordinary change that
retires an obsolete module, fixture or configuration file could not be finished. Writing the file
empty is not a deletion: an empty file has other bytes and meaning (a test runner still loads an
empty test file, a config loader still finds an empty config).

## Decision

### The tool

- `workspace_delete { path, revision }` deletes one existing regular file. It is not a grant of
  its own: the write grant authorizes it. It is offered (RUN_STARTED `offeredTools`) only on a
  coding run whose executor implements it and checks whole-file write preconditions (ADR-0159):
  hosted always; a private pool when a worker at `aicos-private-worker/1.1.0` or later was online
  at run start. A call on a run without the offer is rejected (TOOL_REJECTED) naming the release.
- The revision is the SHA-256 of the file's bytes as reads, writes and edits give it. It is checked
  against the committed working copy before the deletion is marked pending: missing revision or a
  malformed one (`invalid_input`), stale revision (`stale_revision`, naming the current one), no
  such file (`not_found`), a directory, a link or any non-regular file, traversal and metadata
  paths (`path_refused`). A refused call stores nothing, records no TOOL_SUCCEEDED and moves no
  committed state or cursor. On a pool the platform first checks what its records know (a path the
  run wrote or deleted), refusing without a job, and re-checks the pool's `deleted` result (path,
  revision, offer, records) before recording it.
- The file is removed and the directories it leaves empty are pruned (git has no empty
  directories), identically in the working copy, every rebuild and the clean copy.

### The ordered operation with an explicit absent state

- TOOL_SUCCEEDED `{ tool: 'workspace_delete', path, deleted: true, previous }`: no artifact, no
  `sha256`. The working copy fold is now base + ordered operations, each a whole content or
  `null` (absent). The committed state chain hashes a deletion as `path\0absent`, which no content
  digest can equal; the workspace revision a report or pull request is bound to hashes a deleted
  path as `absent` (worker `workspaceRevision`, API `revisionOf`). The last operation per path
  wins, so delete-then-recreate holds the recreated bytes; a deleted path comes back only through
  a guarded create.
- Durable replay, the full-history rebuild (`recovery.writes`, the preparation's `writes`) and the
  compact rebuild (`files` content `null`, manifest digest `null`) carry the same operations. The
  compact rebuild checks that every deleted path is absent from the rebuilt directory.
- The clean verification copy applies the final operations to the base: a deletion of a path the
  base holds removes it and yields `{ path, sha256 }` of its base bytes; a deletion of a path the
  base never had (created and deleted by the run) changes nothing and is left out of the tree
  changes (a provider refuses to delete a path its base tree does not have). The publication's
  tree changes are the writes plus those deletions (`content: null` → `sha: null`).
- The deleted paths and their previous (base) digests are recorded with SANDBOX_EXECUTED (the
  test evidence of that revision), PR_OPENED, both evidence records, and the pull request body
  (`Files deleted: \`path\` (was \`sha256:…\`)`). A pool publication that carried a deletion must
  report `deleted`, each one a recorded deletion at most once, or it is refused.
- Files written lists a deletion as a version (`tool: workspace_delete`, `status: deleted`,
  `previous`); it is tested/published when the recorded revision equals the recomputed one.
  Compare answers `unavailable: deleted` when either side is a deletion. Earlier artifacts stay
  available.

### Inherited deletions (ADR-0161)

- A start from an attempt whose last operation on a path deleted it pins the path with
  `deleted: true`, `sha256` the revision deleted, size 0 and no artifact (migration 0147 makes the
  artifact columns nullable under a shape check). The manifest digest hashes it as
  `path\0absent <revision>`. The insert trigger checks that the source run recorded that deletion
  (its own TOOL_SUCCEEDED, or one it inherited itself). The fresh run applies it first, with the
  other inherited files; its notice names deleted paths apart.

### Private workers

- New pool feature `workspace_delete` (release 1.1.0): migration 0147 derives it in `pool_jobs.needs`
  for a `workspace_delete` job and for any job carrying a recorded deletion (a null content in a
  recovery's `writes` or `files`, a null digest in its manifest history, a null content in a
  preparation's `writes` or a publication's `files`), adds it to `auth.worker_pool_lease`'s feature
  list (every earlier feature kept) and gives such jobs `operation = workspace_delete`. A known-older
  worker passes them over: never leased, no attempt consumed. The private worker reports
  `aicos-private-worker/1.1.0`.

## Consequences

- An obsolete file can be removed with the same revision discipline as a replacement, and the
  removal is tested, published and inspectable like any other change.
- Runs started before this change record no offer and keep their tools; their histories replay
  unchanged (the workflow code is untouched).
- Until migration 0147 is applied, the Files written and file-start reads (which select the new
  `deleted` column) fail on that database.
- The Files written finder (ADR-0157, `apps/api/src/search/file-search.ts`) still searches
  written and edited paths only.

## Verification

- `apps/worker/src/workspace-delete.test.ts` (real archives: refusals touch nothing; live
  deletion, full replay and compact rebuild give identical trees and states; absent ≠ empty;
  clean copy with base and created-then-deleted paths; pool deletion and rebuild on another
  worker's empty disk).
- `tests/integration/workspace-delete.api.test.ts` (hosted and 1.1.0 pool: refusals, deletion,
  loss and rebuild, tests, Git tree, evidence, PR body, Files written, compare; delete-then-
  recreate and create-then-delete; a fresh run inheriting a deletion, trigger refusal of an
  unrecorded one; 1.0.0-only run not offered; lease pass-over without attempts for every
  deletion-carrying job form; replay), `packages/domain/src/pools.test.ts`.
