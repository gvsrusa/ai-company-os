# ADR-0146: Cross-project run finder, and plan draft search

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api, contracts, web
- **Amends:** ADR-0052 (tenant search), ADR-0140 (project-scoped run search), ADR-0095 (exact
  draft navigation)
- **Requirements:** WORK-001, NFR-002 (tenant isolation)

## Context

1. ADR-0140 made runs findable by task title, but only inside one project, and the run-state
   filter needs a project. A founder who remembers "the failed checkout run" must also remember
   its project. Two companies can have identically named projects and tasks.
2. An objective's draft list shows the newest 50 drafts. An older draft opens by id
   (`?draft=`, ADR-0095), but plan drafts had no search kind. Someone looking into why work was
   proposed is unlikely to have saved the UUID.

## Decision

### Run finder (explicit Runs mode)

- New `GET /v1/tenants/:tenantId/run-search` (`RunSearchQuery`, `.strict()`), gated by
  `run.read`. It returns `SearchPage` with only `run` results. The mixed search is unchanged:
  without `projectId`, title text still finds no run (ADR-0140). Tenant-wide lookup by title or
  state is possible only through this explicit endpoint.
- Inputs: `q` (trimmed, empty or 2–200 characters), `state` (one recorded run state),
  `projectId` (optional) and `cursor`/`limit` (≤ 25). Text or a state is required. A single
  character, or neither text nor state, gets 400 `validation_failed`.
- Text matching is the same as ADR-0140: the brief's pinned title and the task's current title,
  using the better tier (exact → prefix → contains), with LIKE metacharacters treated literally.
  A renamed task is found by either title. A legacy run without a pinned brief is matched by the
  current title and labelled `titleSource: 'task'`. A state-only search has no text tier, and its
  results carry `match: 'state'`, a new match value that only this endpoint returns.
- `projectId` keeps results to the run's recorded project (`agent_runs.project_id`). It is
  resolved under RLS, and a project the caller cannot see gets 404. Tenant, project, state and
  text are all part of the WHERE clause, so they apply before ranking and the keyset.
- Order: tier, then the run's time (`ended_at`, else `started_at`, else `created_at`)
  descending, then id descending. The keyset cursor holds `(tier, exact timestamptz text, id)`,
  so tied timestamps page without gaps or duplicates and there is no offset ceiling. The cursor
  is sealed with the HMAC codec to the scope `[tenant, reader, lower(q), state, project]`. A
  cursor replayed with another text, state or project, or by another reader, gets 400
  `invalid_cursor`.
- Results carry company, project, employee, queued/started/ended times and the recorded state
  (`SearchRun`), so similarly named runs in two companies can be told apart. Only titles and
  structured state are read. Prompts, output and brief text are not.

### Plan draft search

- `plan_draft` is added to `SEARCH_KINDS`, under the detail endpoint's read (`company.read`).
  Text finds drafts only with `kind=plan_draft`, so the mixed search keeps its current mix. An
  exact draft id is found in any search, because ids are unique and nothing else matches them.
  `plan_draft` is not project-scoped (`projectId` with `kind=plan_draft` gets 400).
- A draft matches by its objective's title as snapshotted on the draft and as it is now, by any
  of its proposed tasks' titles, or by its exact id. Ranking uses the best tier of any of those
  titles. A lateral pick of the best matching task keeps it to **one row per draft**. A failed
  generation with no proposed tasks still matches by its objective or id. Task descriptions are
  not searched.
- Project, objective and company come from the draft's own row, joined through composite
  `(tenant_id, id)` keys. The tenant is in the WHERE clause and RLS applies on top, before
  ranking, LIMIT and OFFSET. Paging uses the existing kind-bound offset cursor.
- Each result carries `planDraft` (`SearchPlanDraft`): objective id and current title, status,
  planner, `createdAt`, `retryOf`, `replacedBy`, `taskCount`, and `field` (`id`, `objective`,
  `task`) with the matching task's title. A retry is its own result and names the failed draft it
  replaces, which in turn names its replacement.
- It opens at `/t/:tenantId/o/:objectiveId?draft=:id`. The objective page reads that exact draft
  and shows it only when it belongs to the objective. A mismatched objective URL shows "not
  found" and never substitutes the newest draft (unchanged ADR-0095 behaviour, checked again in
  the browser).

### Web

- The palette gains a "Search for" switch with three modes: Everything (unchanged), Runs (a
  state select, a project select listing every project with its company, optional text, and
  "Show more runs" paging through the cursor) and Plan drafts. Run rows name the company,
  project, employee, state and time. Draft rows name the company, project, state and date,
  planner, retry/replacement, and the matching proposed task as plain text.

## Consequences

- No migration and no new index. Both queries run under the search's 2 s statement timeout. A
  tenant-wide state-only scan of `agent_runs` is bounded by the page size and the keyset. If it
  becomes slow, add a `(tenant_id, state)` index.
- Every human role has `run.read` and `company.read`, so the only role refused is the service
  principal. The negative tests cover other tenants, no membership, foreign projects and drafts,
  and changed-filter cursors.
- Tests: `tests/integration/run-finder.api.test.ts`,
  `tests/integration/plan-draft-search.api.test.ts`. The existing search suites pass unchanged.
