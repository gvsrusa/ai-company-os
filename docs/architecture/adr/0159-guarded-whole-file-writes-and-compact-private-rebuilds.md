# ADR-0159: Guarded whole-file writes, and compact private rebuilds

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** worker, agent-runtime, db, domain, web (run inspector text)
- **Amends:** ADR-0127 (committed working copy), ADR-0132 (version-sensitive pool jobs, same-worker
  recovery), ADR-0136 (private write limits), ADR-0137 (structured refusals), ADR-0147 (targeted
  edit)
- **Requirements:** RUN-005, RUN-006, RUN-012, NFR-002

## Context

1. `workspace_edit` names the revision it was made against; `workspace_write` replaced an entire
   existing file from a path and content only. A call assembled from an older read (typically
   across a repair turn) silently erased an earlier successful edit or write.
2. A private run's lost working copy was rebuilt from every recorded write in order. Repeated
   repairs of one file made that history grow with each version, so a run was refused its next
   write (`publication-limit.ts`) even though its final change fitted one publication easily.

## Decision

### Guarded whole-file writes

- New offered feature `write_precondition`, recorded in `RUN_STARTED.offeredFeatures` when the
  run holds the write grant and its executor checks it: hosted always; a private pool when a
  worker at `aicos-private-worker/1.0.0` or later was online at run start. Runs started earlier
  (no such record) keep the plain write; the workflow code is unchanged, so old histories replay.
- On such runs the model sees `WORKSPACE_WRITE_GUARDED_SPEC`: `revision` replaces the existing
  file only while it is that revision (`sha256:` of its bytes, as reads, writes and edits give
  it); without `revision` a write only creates (`ifAbsent: true` says so explicitly). An
  unconditioned write can therefore never replace a file. `ifAbsent: false` without a revision,
  both together, or a malformed revision are refused as invalid input.
- The precondition is checked against the committed working copy before the write is marked
  pending (`beginWrite`): hosted after `ensureWorkspace` (so also after a rebuild); on a pool the
  platform first checks what the run's records know (a path the run wrote has its last write's
  digest), refusing without a job, then sends `writeGuard` with the job and the pool checks its
  committed copy. The platform re-checks the pool's `written` result against its records.
- Refusals are ADR-0137 structured refusals and name the current revision:
  `file_exists` (new code), `stale_revision` (as for an edit), `not_found`, `invalid_input`. A
  refused call stores no artifact, records no `TOOL_SUCCEEDED`, so it creates no file version and
  moves no committed state or cursor. Success returns `revision` (= `sha256`) and, where known,
  `created`; `TOOL_SUCCEEDED` adds `precondition` (`absent`/`revision`) and `replaced`. The
  successful artifact format is unchanged, so compare, rebuild and publication use it as before.
- A worker that refuses `writeGuard` (strict input) produces a tool error, not a failed run.

### Compact private rebuilds

- New offered feature `compact_recovery`, recorded at start for a private run when a 1.0.0 worker
  was online. Its same-worker recovery job (ADR-0132) then carries, instead of `writes`, the
  final content of each changed path in first-write order (`files`) and a manifest
  `{ v: 1, baseSha, state, history: [{path, sha256}…], files: [{path, sha256}…] }`. The full
  ordered digest history keeps the logical workspace state exactly what a full replay derives,
  so listing, read, search and children cursors and later writes continue unchanged.
- The worker verifies before building: manifest base = pinned base (and the archive digest), the
  history derives `state`, `state` = the job's committed state, `files` = the history's last
  write per path, and each content hashes to its digest. It builds base + final files in a fresh
  directory, reads every changed file back and checks its digest, and only then swaps the
  directory in and writes the sidecar with the manifest's state. Anything else is refused
  (`PoolInputInvalid` / `RepositoryNotReady`) and leaves no copy that looks current.
- The planner uses the compact form only when the run recorded the offer and a 1.0.0 worker is
  online now; otherwise the full-history form as before. Every earlier write stays recorded (the
  inspector, compare and Files written keep the full history).
- Limits: on compact runs a write (and an edit's bound) is measured against the serialized
  compact recovery jobs it may need (that change's own recovery with the files before it, and
  the next operation's recovery with the files after it) plus the publication, built by the same
  functions as the real jobs. Runs without the offer keep the existing history limit.

### Pool jobs and release

- Migration 0142 adds `write_precondition` (`workspace_tool` with `writeGuard`) and
  `compact_recovery` (`recovery` with a `manifest`) to the generated `pool_jobs.needs`, and both
  to `auth.worker_pool_lease`'s feature list; a known-older worker passes such jobs over without
  an attempt. `POOL_JOB_FEATURE_RELEASES` gives both 1.0.0, and the private worker reports
  `aicos-private-worker/1.0.0`.

## Consequences

- A stale whole-file replacement cannot erase a later write on new runs; the model gets the
  revision it needs to retry deliberately.
- Repeated repairs of one file on a 1.0.0 pool cost one file's content in a rebuild, not every
  version. If only older workers remain online the planner falls back to the full history, and a
  run whose history no longer fits one job fails at enqueue (as before for older runs).
- Any later migration that redefines `auth.worker_pool_lease` must keep both feature names in its
  list, or polling workers that report lacking them get no jobs.

## Verification

- `apps/worker/src/workspace-write-guard.test.ts`, `apps/worker/src/compact-recovery.test.ts`
  (real archives: identical bytes, state and cursors to a full replay; corrupt manifest, other
  base, wrong state, tampered content refused; a rebuild on another worker's empty disk).
- `tests/integration/guarded-write-compact-rebuild.api.test.ts` (hosted and 1.0.0 pool: read A,
  edit to B, stale replacement from A refused after a lost copy, B survives; racing creates;
  missing target; old run contract; compact rebuild past the history limit vs 0.9.0 limits;
  replay), `tests/integration/pool-lease-version.api.test.ts` (0142 lease matching),
  `packages/domain/src/pools.test.ts`.
