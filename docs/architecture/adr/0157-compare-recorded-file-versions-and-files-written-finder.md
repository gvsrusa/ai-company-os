# ADR-0157: Compare recorded file versions, and find the run that wrote a path

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api, contracts, web, database
- **Amends:** ADR-0146 (run finder), ADR-0149 (paged run evidence), ADR-0152 (Files written)
- **Requirements:** RUN-005 (execution trace), NFR-002 (tenant isolation)

## Context

1. Files written (ADR-0152) lists every committed version of each path a run wrote, but to see
   what a repair attempt changed after a failed test a founder had to open two artifacts and
   compare them by hand, including on failed runs that never opened a pull request.
2. The run finder (ADR-0146) finds runs by task title or state, and the inspector lists one run's
   files. A founder who remembers only a path (`src/billing/rounding.ts`) had no way back to the
   runs that wrote it.

## Decision

### Compare with previous write

- New `GET /v1/agent-runs/:runId/files/compare?path=&seq=&upTo=` (`run.read`,
  `RunFileCompareQuery` → `RunFileComparison`). The run's writes are folded exactly as Files
  written folds them (shared private `fold`), as of `upTo` (default: the run's last event). `seq`
  must be a committed (`TOOL_SUCCEEDED` `workspace_write`/`workspace_edit`) write of `path` in this
  run at or before the bound; anything else (refused edit, other path, other run's sequence, a
  write appended after the bound) is 404. `previous` is the path's committed write before it.
- Each side is a `RunFileVersion`: event place, tool, digest, availability and the
  tested/published labels recomputed from verified writes, so the failed verification between two
  edits is shown on the version it tested.
- `state`: `first_write` (no predecessor), `compared`, or `unavailable` with `missing`,
  `mismatch` (either side; the ADR-0152 ownership and digest rule is re-applied to the bytes read
  for the diff), `not_text` (not UTF-8 or contains NUL) or `too_large` (a side over
  `RUN_FILE_DIFF_SIDE_BYTES_MAX` = 256 KiB; bytes over it are never fetched). `identical` compares
  recorded digests.
- The diff (`apps/api/src/runtime/run-evidence-diff.ts`) is a line diff: common prefix/suffix
  trimmed, Myers alignment bounded at 1,000,000 steps (past it `minimal: false` and the changed
  region is shown removed then added), 3 context lines, at most `RUN_FILE_DIFF_LINES_MAX` (400)
  lines returned (`truncated`), each cut at 500 characters (`clipped`); `added`/`removed` count all
  changes. Text is returned as data and rendered by React as escaped text.
- Reads stored events and artifacts only: no worker, Temporal, pool, provider or GitHub call.

### Files written finder

- New `GET /v1/tenants/:tenantId/file-search?q=&projectId=|repositoryId=&cursor=&limit=`
  (`run.read`, `FileWriteSearchQuery` → `FileWriteSearchPage`). Only the `path` and `tool` of
  successful `workspace_write`/`workspace_edit` events are read: no artifact bodies, prompts,
  search literals, previews or other tools. A historical write that recorded only tool and path is
  found; a missing artifact does not hide a write (availability is checked when the inspector
  opens it).
- Matching is literal and case-sensitive; every match is a path suffix (LIKE metacharacters
  escaped). Tiers: exact path → exact basename (query without `/`) → other suffix. One row per run
  and path with the write count and the latest matching write (time, tool, inspector place).
- Scope: optional project or repository (not both; 404 when not visible). The repository is the
  one the run snapshotted at queue time (`test_profile.repositoryId`), else its task's. Scope is in
  the WHERE before ranking and the keyset `(tier, write time desc, run id desc, path)`. The signed
  cursor is bound to tenant, reader, text and scope.
- Migration 0140: partial index `run_events (tenant_id, reverse(payload->>'path')
  text_pattern_ops)` on successful write/edit events, so the suffix is a prefix range. Index only.

### Web

- Files written: "Compare with previous write" beside every version that has a predecessor
  (latest and earlier), "first recorded write" otherwise; links carry the page's `upTo`.
- `/t/:tenantId/run/:runId/compare`: versions table (event links, size, digest, tests and
  publication), the diff with +/− marks and screen-reader words, truncation and non-minimal notes,
  and "Comparison unavailable" states.
- Palette "Files written" mode with Project and Repository filters (repository choices are the
  repositories its answers named); each row opens the inspector at the latest matching write.

## Consequences

- Comparing re-reads at most two artifacts per request; the fold is the existing bounded fold.
- The finder costs one index range scan per tenant plus place computation for the returned page.
