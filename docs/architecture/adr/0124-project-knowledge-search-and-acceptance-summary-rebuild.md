# ADR-0124: Accepted-work summaries in the project search, and rebuilding a missing summary

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api, contracts, database, web
- **Amends:** ADR-0100 (knowledge in the tenant search), ADR-0115 (acceptance summaries),
  ADR-0120 (project-scoped search)
- **Requirements:** NFR-002 (tenant isolation), KNW-005, KNW-009

## Context

1. The summary written when a task is accepted explains why the work passed. It is knowledge
   scoped to the task's project. The project-scoped palette (ADR-0120) searched only tasks,
   requirements and pull requests, so a founder inside a project could not find that summary
   there.
2. Acceptance survives a knowledge-ingestion failure by design (ADR-0032). ADR-0120 fixed oversized
   summaries, but an independent write failure still left the accepted work missing from search.
   The failure was recorded and could not be recovered. Running the ingestion path again later
   would read the task's current description, the current time and evidence recorded after the
   decision. That would produce a different account of the acceptance.

## Decision

### Project knowledge in the project search

- `knowledge` joins `PROJECT_SCOPED_KINDS`. With `projectId`, both the mixed search (no `kind`)
  and `kind=knowledge` read only items with `scope_type = 'project'` and `scope_id` set to the
  project. The filter is part of the knowledge query's WHERE clause, so it applies before ranking,
  the per-kind cap, LIMIT and OFFSET. The classification and lifecycle filters stay the same:
  current and stale items only, and restricted items for owners and admins only. An exact id
  finds an item only in its own project. The cursor scope already contains the project and kind,
  so a cursor from one project is `400 invalid_cursor` in another.
- Company-wide and application-wide knowledge stays in the tenant-wide search. Nothing is copied
  into a new index.
- `SearchKnowledge.acceptance` (`{ taskId, taskTitle, transitionId | null }`, or null) names the
  acceptance a `task_completion` summary records. The palette hint names the accepted task. The
  result opens the knowledge page, which links the acceptance receipt.

### One summary per acceptance (migration 0111)

- `knowledge_items.origin_transition_id` holds the exact in_review → accepted transition that the
  summary records. A composite FK `(tenant_id, company_id, origin_task_id, origin_transition_id)`
  references a transition of the item's own task. A partial unique index on
  `(tenant_id, origin_transition_id)` allows at most one item per acceptance.
  `rebuilt_from_failure_id` points to the recorded failure that a rebuild recovers, through a
  composite FK. Both columns are immutable content, enforced by the extended lifecycle guard.
- Ingestion at acceptance now sets `origin_transition_id`. It uses the receipt's transition, or
  without a receipt, the task's acceptance in the current transaction. Existing items keep NULL.
  An acceptance whose ingestion failed has no item to backfill.

### Rebuilding from the acceptance's records

- The exact acceptance for a task-summary failure is the task's `accepted` transition recorded in
  the same transaction as the failure: same `created_at` as the failure's `at`, compared in SQL at
  full precision, and the same correlation id.
- `KnowledgeIngestFailure.recovery` (task subjects only; null otherwise) has a `state`:
  - `rebuildable`: the transition and its receipt exist, at least one evidence record existed at
    acceptance, and no summary of the transition exists.
  - `rebuilt`: a summary of the transition exists, and `summaryId` identifies it.
  - `not_reconstructable`: required records are missing.
    `missing` lists in words what a rebuilt summary leaves out, or which records are missing.
- `POST /v1/knowledge/ingest-failures/{failureId}/rebuild` requires `knowledge.write`, so members
  can rebuild and auditors get 403. A failure from another tenant, or an unknown failure, is 404.
  The body is built only from immutable records:
  - the receipt's frozen title, criteria, task version and reason;
  - the transition's time, used as the acceptance time and as `captured_at`;
  - the recorded per-criterion assessments;
  - the reviewer's cited-evidence snapshots (`task_transition_evidence`);
  - evidence linked to the task, its runs and its pull requests that existed at the acceptance.
    Evidence recorded after the acceptance is never listed. The task description at acceptance was
    never recorded, so the summary leaves it out and says so. It also names the failure it recovers
    and when it was rebuilt.
- Rebuilds are deduplicated by acceptance. A per-task transaction advisory lock serializes
  rebuilds of the same task, and the unique index (`ON CONFLICT DO NOTHING`) stops a second item.
  A retry or a rebuild that loses a race returns `200 { outcome: 'already_present' }` and writes
  nothing. The failure row stays as it is, since it is immutable. No task transition, receipt or
  task event is written. The rebuild is audited as `knowledge.summary_rebuilt` and emits
  `KnowledgeItemCreated` with `rebuiltFromFailureId`.
- When records are insufficient, the response is `409 summary_not_reconstructable` and `errors`
  lists what is missing. This covers an acceptance without a receipt (one that predates receipts),
  no recorded transition, no evidence at acceptance, and a subject that is not a task.
- On the knowledge page, the failures table shows **Rebuild summary** to people who can write
  knowledge, with a link to the acceptance receipt and what the summary will leave out. After a
  rebuild it shows "Summary rebuilt" with links to the summary and the receipt. When a rebuild is
  impossible, it shows what is missing.

## Consequences

- Founders find why a task passed from inside its project without leaving the scope. Other
  projects' matches can no longer crowd it out of the capped mixed results.
- A recorded failure becomes recoverable without rewriting history. A rebuilt summary is a
  faithful but reduced account: it has no description, and that omission is stated.
- Acceptances recorded before receipts cannot be rebuilt. The UI and the API say why.
