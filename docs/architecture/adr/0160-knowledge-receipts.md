# ADR-0160: Knowledge receipts: which item versions a run received, in both directions

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** worker, database, api, contracts, web
- **Amends:** ADR-0031 (knowledge store), ADR-0149 (run inspector evidence)
- **Requirements:** KNW-003, KNW-009 (provenance and freshness), RUN-005 (execution trace),
  NFR-002 (tenant isolation)

## Context

`knowledge_search` returns up to ten items, each with up to 2,000 characters of body. Its
`TOOL_SUCCEEDED` event keeps only a 500-character `resultPreview`, so later results (often the
stale ones, which rank lower) are not in any record. A founder correcting a stale instruction
could not tell which runs had been given it, and a run's inspector could not say which knowledge
it was given.

## Decision

### Recording (worker, the tool-success transaction)

- New table `knowledge_receipts` (migration 0143): tenant, company, run, `event_seq` (the call's
  `TOOL_SUCCEEDED` event), `position` (1-10), `knowledge_item_id` (the immutable item-version
  row), and freshness at retrieval (`item_status` current/stale, `age_days`, `expired`). No title,
  body or excerpt is copied. Primary key `(tenant_id, run_id, event_seq, position)`; composite FKs
  to the run, to the success event `(tenant_id, run_id, seq)` and to the item version; rows are
  immutable.
- `knowledgeSearchTool` (`apps/worker/src/knowledge-receipts.ts`) runs the search, and the
  receipts are inserted after the success event in the same transaction, so a rolled-back call
  leaves neither. The event carries `knowledgeReceipts: { truncated }` as the marker that its
  receipts were recorded (a count is deliberately not stored in the event payload, which every
  member can read).
- Repeated calls are distinguished by their event sequence. A replay of a call whose success
  event already committed (its result was lost) does not search again: it rebuilds the result
  from the receipts and the immutable item rows, so the run is given exactly what was recorded and
  nothing is written twice. Any other event already at that sequence (a recorded failure, a
  pre-feature success) is left alone: the search runs and nothing is recorded.
- Worker RLS: insert only for its own run and company, only for a knowledge_search success event
  of that run, only for an item version it can read (never restricted).

### Reading (API)

- `GET /v1/agent-runs/:runId/knowledge-received?cursor=&limit=` (`run.read`,
  `KnowledgeReceiptsQuery` → `RunKnowledgeReceived`): the run's successful knowledge_search
  calls (event place, `recorded`, visible `received` count; at most 200), and its visible receipts
  in `(eventSeq, position)` order, keyset-paged, with the item's kind, title, classification,
  status now and successor.
- `GET /v1/knowledge/:knowledgeId/receipts?cursor=&limit=` (`knowledge.read` →
  `KnowledgeVersionReceipts`): runs (any state) that received exactly this version, one row per
  run (receipt count, first/last receipt, freshness at the latest), latest first, keyset-paged on
  `(last receipt µs, run id)`; `unrecordedSearches` counts the company's successful
  knowledge_search calls recorded before receipts existed (partial index on `run_events`).
- Visibility is applied before counts and pages: a receipt is visible only when its version is
  readable by the reader (row policy on `knowledge_receipts` through `knowledge_items` RLS) and
  every successor up to the current head is readable too (recursive lineage walk). A restricted
  successor therefore hides the earlier version's receipts from members and auditors in rows,
  totals, per-call counts and pages; on the item view they get an empty list (indistinguishable
  from "no run received it"). A version the reader cannot read is 404.
- Pre-feature history is labelled unavailable: a call without the marker is `recorded: false,
  received: null`, distinct from a recorded call with zero results (`recorded: true, received: 0`).

### Web

- Run inspector: **Knowledge received** (separate component, `#knowledge-h`, `?kr=` page cursor).
- Knowledge entry: **Runs that received this version** (`#runs-h`, `?runs=` page cursor).
- Both say that a receipt records what the tool returned, not that the model read or relied on it.

## Consequences

- One extra insert of at most ten narrow rows per knowledge_search call.
- Runs and searches before migration 0143 are never reconstructed: their previews are not a
  complete record.
- Replay rebuilds rely on item content being immutable (ADR-0031); a version's classification,
  company and body never change after it is written.
