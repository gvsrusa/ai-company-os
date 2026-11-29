# ADR-0136: Bounded workspace reads and the private publication limit at write time

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** worker, agent-runtime
- **Amends:** ADR-0127 (working copy, paged listing, clean-copy publication), ADR-0132 (pool job
  features), ADR-0046 (pool job size)
- **Requirements:** RUN-012, LIF-003, NFR-002

## Context

`workspace_read` read the whole file into memory and refused it above 200,000 bytes, so an
agent that found a large source file (ADR-0127 listing) could not inspect it, and an allowed file
could still consume a large part of the model's context. Separately, on a private pool every
individual write could succeed while the eventual clean-copy publication (one `publish` job with
the latest content of every changed path) exceeded the 1 MB pool job limit: the run failed only at
publication, after the founder had paid for all of it.

## Decision

### Bounded reads (both executors)

- `workspace_read` takes optional `maxBytes` (64–65,536) and `cursor`. Either one asks for a
  page (cursor alone: 32,768 bytes). Without both the original whole-file call is unchanged; its
  "too large" error now names the size and points at `maxBytes`/`cursor`.
- A page (`apps/worker/src/read-window.ts`) reads at most `maxBytes` bytes from disk at the
  position (`open` with `O_NOFOLLOW` + positioned reads, never the whole file). Independently,
  the content as the model receives it (JSON with `<`, `>`, `&` escaped, `escapeJson`) is kept
  within 98,304 bytes, so quotes, control characters or markup cannot multiply the response.
- A page never splits a UTF-8 character (an incomplete trailing character waits for the next
  page). Invalid UTF-8 or NUL is refused as binary; an empty file is a complete empty page.
- The result: `path` (normalized), `content`, `start`/`end` (byte range, end exclusive), `size`,
  `complete`, `nextCursor`. The cursor (`wr1:`) binds run, normalized path, committed workspace
  state (ADR-0127) and byte position; a write in between, another run's or another path's cursor,
  and a position inside a character are refused with what to do. Path rules are the existing
  ones (relative, no metadata directories, no symlinks).
- Every page is one tool call and counts against the run's existing tool-call limit.
- **Private pools.** A bounded read is sent as the strict top-level field `readWindow`
  (`{cursor, maxBytes}`) beside `workspaceState`, answered with `status: 'read_window'`. The
  platform validates the request before dispatch and re-checks the pool's page
  (`windowProblem`: asked path, start at the cursor position, range within the file and page,
  content of exactly that many bytes within the encoded bound, completion flag, continuation
  bound to this run/path/state and the page end exactly when the file goes on). A whole-file
  answer to a page request is refused. Lease-time negotiation is ADR-0132's predicate: migration
  0119 derives `read_window` from `input ? 'readWindow'` (release 0.5.0), so a known 0.4.x worker
  passes over the job. The worker's strict parser stays the final check: when a worker the lease
  could not judge (unrecognized version) refuses the field, the agent gets a tool error saying
  the private worker cannot read part of a file (read the whole file or upgrade) and the run goes
  on. The private worker release is `aicos-private-worker/0.5.0`; the platform's required
  release stays 0.4.0.

### Publication limit at write time (private runs only)

- Before a private run's `workspace_write` is dispatched to the pool, the platform builds the
  prospective `publish` job input exactly as the publication will (the shared `poolPublication`
  function now also builds the real plan) from the verified recorded writes plus this write
  (latest content per path), and measures its UTF-8 JSON serialization (paths, escaping,
  metadata). The `repair` flag is counted while the run may still be offered its repair. Above
  the limit the write is refused with the measured bytes, the limit and how much to cut.
- Reconstruction is accounted separately: the `prepare_workspace` job that rebuilds a lost copy
  carries the ordered write history, repeated writes included (`poolRebuild`). A write that
  would push it over the limit is refused with that reason (the files already written still
  publish). More than 1,000 changed paths or recorded writes (the contract's bounds) are refused
  the same way.
- A refusal is a `TOOL_FAILED` recorded before any pool job: the pool's disk, the committed
  state, the clean-copy revision and the durable write records are untouched; a later smaller
  write publishes exactly what passed verification. Hosted runs are unchanged. The enqueue check
  in `poolJob` stays authoritative (retries, older runs, every other job).
- The limit is `POOL_JOB_MAX_BYTES`; the worker dependency `poolWriteLimitBytes` may only lower
  it (tests).

## Consequences

- Agents can inspect any part of a large text file in bounded, verifiable pages on both paths.
- A private agent learns about an unpublishable change while it can still reduce it.
- Every write's content is also in the conversation each private model step carries, so with the
  real 1 MB limit the `model_step` job usually reaches the limit before the publication does
  (`PoolJobTooLarge` on the step). This ADR does not change that; the write-time check covers the
  publication and rebuild payloads themselves, and the integration suite uses a lower limit to
  reach them.

## Tests

`apps/worker/src/read-window.test.ts` (exact reconstruction, 4-byte boundary, empty, binary, NUL,
exact page size, encoded bound against `escapeJson`, stale/foreign/other-path cursors, symlink,
metadata path, pool page re-check). `integration/bounded-read-publication-limit.api.test.ts`
(hosted and pooled: a 254 KB one-line file with multibyte boundaries reconstructed exactly over
four pages, empty and exact-size files, the original small read, refusals after a write, for
another run, another path, a symlink and `.git`; an older pool's refusal as a tool error; private
publication exactly at the limit and one byte over with multibyte and escaped content, published
files and the sent publish job measured exactly; repeated overwrites that fit one publication but
not a rebuild; hosted unchanged). `integration/private-pool.test.ts`,
`integration/pool-worker-version.api.test.ts`, `integration/working-copy-recovery.api.test.ts`
(still pass with release 0.5.0).
