# ADR-0177: Stop an agent cycling between two unchanged workspace pages

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** worker (platform and private pool), agent-runtime
- **Amends:** ADR-0169 (repeated workspace reads), ADR-0122 (one repair)
- **Requirements:** RUN-005, RUN-012, NFR-002

## Context

ADR-0169 stops the same complete batch of successful `workspace_read`s repeated in consecutive
turns. An agent alternating between the same two unchanged pages (`A B A B …`) never repeats the
batch before it, so it could spend the rest of its step and tool-call allowance re-reading two
pages whose content it already has.

## Decision

- The same batch identity as ADR-0169 is reused: each complete batch made only of successful
  `workspace_read`s has a signature built from each read's key (canonical path, requested window,
  returned revision, byte range, file size, content digest). Hosted results and private results
  re-checked by the platform produce the same keys.
- `nextReadCycle` (pure, deterministic, in `packages/agent-runtime/src/read-streak.ts`) keeps a
  bounded window (at most six batches: signatures, page identities and success event sequence
  numbers, never contents) of the run of batches that alternate between exactly two different
  signatures. Any other batch (another tool, a refusal, a write, a test run, an empty batch or a
  final answer) clears it. A new page or a changed revision (a new key) starts a new pair; the
  same batch twice in a row is the consecutive streak's case and restarts the cycle, so the two
  rules never fire on the same batch.
- `A B A B` earns one correction naming both pages (path and byte range, other reads of the turn)
  and each one's available continuation (the platform's next cursor, or the end of the file).
  Completing the same cycle again (`A B A B A B`) ends the run `failed` with
  `repeated_workspace_read: the agent kept alternating between …; read at events #…`, citing every
  read in the window. The terminal event carries `repeatedRead {tool, path, seqs}` (both paths when
  they differ), so the run inspector's existing evidence cites each read with no contract change.
- During a repair (ADR-0122) the cutoff ends the attempt through the existing `endRepair` path, so
  the run's publication choice (ADR-0169 Publish only if final tests pass) decides whether the
  workspace is withheld or published as it stands. A returned repair request clears the cycle.
- Versioned with the workflow patch `workspace-read-cycle-v1`, decided once at workflow start.
  Histories recorded before it (which went on alternating) replay as recorded.

## Consequences

- An agent stuck between two pages stops after at most six such turns, with one prior chance to
  change course. Pagination, rereads after an edit, a test between reads and a changed second page
  all continue.
- Longer cycles (`A B C A B C`) are not detected; the general budgets still bound them.
- No migration, contract or UI change: the terminal record shape is ADR-0169's.

## Tests

`packages/agent-runtime/src/read-streak.test.ts` (cycle correction, cutoff, clearing cases,
bounded window); `tests/integration/repeated-workspace-read.api.test.ts` (hosted and private:
one correction, cited read events, no model call after the cutoff, other tenant 404 on the
evidence; a test between reads, a reread after an edit, a changed second page and pagination go
on; a gated repair withheld by the cutoff; replay of `agent-run-pre-read-cycle` and
`agent-run-pool-pre-read-cycle`, A B A B A B histories recorded before the change, and of every
history recorded by the suite).
