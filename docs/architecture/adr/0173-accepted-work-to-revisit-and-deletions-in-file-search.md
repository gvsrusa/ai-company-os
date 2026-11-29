# ADR-0173: Accepted work to revisit; deletions in file-history search

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api, contracts, database, web
- **Amends:** ADR-0160 (knowledge receipts), ADR-0166 (knowledge changed since a run),
  ADR-0157 (Files written finder), ADR-0164 (workspace deletion)
- **Requirements:** KNW-003 / KNW-009 (provenance and freshness), RUN-005 (run history),
  NFR-002 (tenant isolation)

## Context

ADR-0166 tells a reviewer, before deciding, that knowledge a run received has since changed. A
correction that arrives after acceptance raises a different question for the founder: which
delivered tasks should be revisited? Nothing connected a corrected version to the acceptances
whose reviewed run received it.

ADR-0164 made deletion a durable, ordered file operation, but the Files written finder
(ADR-0157) still read only writes and edits. Searching for a removed module could omit the run
that removed it, or point at an earlier edit of that same run.

## Decision

### Accepted work to revisit

`GET /v1/knowledge/:knowledgeId/accepted-work` (`knowledge.read`; `KnowledgeAcceptedWork`)
returns, for a superseded or invalidated version, one row per acceptance such that:

- the acceptance receipt (ADR-0073, immutable) names a reviewed run (`reviewed_run_id`), and
  that exact run has a committed knowledge receipt (ADR-0160) of exactly this version. Another
  attempt of the same task never matches; an acceptance without a selected run never matches;
- the acceptance was recorded before the correction: the direct successor's creation for a
  superseded version, `invalidated_at` for an invalidated one (none without a recorded time);
- the run's several retrievals are folded into the row (`receipts`, first and last time, and the
  inspector place of the latest call).

Visibility: the version itself is read under RLS (another tenant's or a restricted version is
404), and the whole successor lineage must be readable before any row, count or correction is
formed (the ADR-0160 rule); a restricted successor yields `total 0`, no rows and no correction.
Rows are ordered by acceptance time, newest first, then transition id, with a keyset cursor.
The relationship is labelled `received_by_reviewed_run`: a receipt does not show that the
material influenced the work. Runs whose searches predate receipts never acquire an inferred
match. Read-only: no acceptance, task or audit row is written.

Web: an **Accepted work to revisit** section on a superseded or invalidated knowledge entry, each
row linking to the task's acceptance receipt and to the reviewed run's latest call that returned
the version.

### Deletions in file-history search

The finder reads successful `workspace_write`, `workspace_edit` and `workspace_delete` events.
A run's operations on a path are folded by event sequence to the latest before filtering, so a
delete then a recreate is present, a write then a delete is absent, and a refusal (never a
`TOOL_SUCCEEDED` event) changes nothing. Each result carries `writes`, `deletes`, `present` and
`latest` (the latest operation, any of the three tools) with its inspector place; ordering and
the keyset use the latest operation's time. A new optional `last` filter (`written` /
`deleted`) is applied in the same WHERE as the project or repository scope, before ranking and
the keyset; it is part of the cursor scope (an unfiltered scope string is unchanged, so its
cursors still open). Literal suffix matching and recorded-path-only search are unchanged.

Migration 0156 replaces the 0140 partial reversed-path index with one whose predicate includes
`workspace_delete` (index only, no data change).

Web: the palette's Files written mode gains a **Last operation** select (Any / Written last /
Deleted last); rows name the run's writes and deletes and open the latest operation's event.

## Consequences

- The founder sees which accepted tasks to revisit after a correction, without the system
  claiming the correction affected them or changing any acceptance.
- File history answers "which run left this path absent" and links to the exact delete event.
- `FileWriteSearchResult.writes` may now be 0 (a delete-only path); clients must not assume a
  positive count.
