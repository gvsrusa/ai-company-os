# ADR-0031: Knowledge store: immutable versions, authority rules as constraints, role-filtered visibility

- **Status:** Accepted
- **Date:** 2026-11-17
- **Requirements:** KNW-001, KNW-002, KNW-003, KNW-008, KNW-009, SEC-008, SEC-012; SAD §4, §7, §15

## Context

The PRD asks for company, project, agent and application knowledge that keeps facts, human
decisions, derived summaries and agent inferences apart (KNW-008), and that always carries its
source, capture time, validity and classification when retrieved (KNW-003, KNW-009). Agents must be
able to look knowledge up, but knowledge is untrusted data in a prompt and never authorizes access
(PRD memory retrieval policy, SAD §15).

## Decisions

1. **One table, one row per version.** `knowledge_items` holds the content, the provenance
   (`source_type`, `source_uri`, `source_revision`, `captured_at`), validity (`valid_until`),
   classification, lifecycle (`status`, `superseded_by`, invalidation reason/by/at) and author
   (`author_type` human | agent | service, `author_id`).
   - Content is immutable: a trigger refuses changes to content columns, and `app_runtime` has
     UPDATE only on the lifecycle columns.
   - `PATCH /v1/knowledge/:id` (If-Match) inserts a new row and marks the old one
     `superseded` with `superseded_by` → new row, in one transaction. Fields left out carry over,
     provenance included; changing a source field re-captures it now. The new row's author is the
     editing person.
   - `status`: current ⇄ stale → invalidated | superseded; the last two are terminal.
2. **Authority rules are CHECK constraints**, so they hold for every writer (API, a future agent
   write path, ingestion services, a superuser):
   - a fact cites a `source_uri` or an authoritative source type (document, repository, api_spec);
   - a decision has `author_type = 'human'`;
   - an agent-authored item is a summary or an inference.
     The same rules live in `knowledgeAuthorityViolation()` (`@aicos/domain`) so the API answers 400
     with a field error before reaching the database. The human API never accepts an author from the
     body: it always records the caller as `human`.
3. **Scope is polymorphic and checked by a trigger.** `scope_type` company | project | agent |
   application; the record must exist in the item's tenant and company (company scope means
   `scope_id = company_id`).
4. **Restricted visibility is enforced by the row policy.** The `app_runtime` policy adds
   `classification <> 'restricted' OR membership_role IN ('owner','admin')` to the usual tenant and
   active-member checks, for reads and writes. The API checks the role too and answers 404 for a
   restricted item a member or auditor cannot see, and 403 when a member tries to record or
   reclassify something as restricted.
5. **Agents read through the run-bound worker role.** `aicos_worker` has SELECT only, through a
   policy limited to the run's company and to non-restricted items (ADR-0023). The
   `knowledge_search` tool returns current and stale items with provenance and freshness, wrapped by
   `untrusted()`. There is no agent write tool yet; when one arrives it records `author_type =
'agent'` and the constraints above apply.
6. **Full-text search in PostgreSQL.** A generated `tsvector` (title weight A, body weight B) with
   a GIN index; `websearch_to_tsquery('english', q)` and `ts_rank_cd` rank results, then capture
   time. Semantic (pgvector) retrieval stays reserved (SAD §5) until measured need.
7. **Freshness is computed on read** from `status`, `captured_at` and `valid_until`
   (`ageDays`, `isExpired`); nothing is stored that can drift.

## Consequences

- Edits change the item id. Clients follow `supersededBy` / `supersedes`; search returns only
  current and stale items by default.
- Automatic staleness and refresh on repository/API/release events (KNW-005, KNW-010) build on
  `status = 'stale'` later.
