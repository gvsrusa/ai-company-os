# ADR-0100: Cross-project dependency picker, and company knowledge in tenant search

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, contracts, web
- **Amends:** ADR-0052 (tenant record search), ADR-0095 (identifier search)
- **Requirements:** NFR-002 (tenant isolation), ORG-003 (task dependencies), KNW-003, KNW-009

## Context

1. **The dependency form offered the wrong tasks.** The API accepts a dependency on any task of
   the same company (ORG-003), but the task page listed only the newest 100 tasks of the task's
   own project in a fixed select. A founder coordinating two products could not pick the other
   product's task. In a large project, an older task could not be picked at all, and two tasks
   with one title looked the same.
2. **Knowledge could not be found from the palette.** Tenant search (ADR-0052, ADR-0095) found
   work records by title or exact identifier. A decision or runbook was reachable only from its
   company's Knowledge page, so the founder had to remember which company recorded it. Knowledge
   has rules the other kinds do not have: classification (restricted items are for owners and
   admins only), lifecycle (superseded and invalidated items are not ordinary results) and
   provenance and freshness on every hit.

## Decision

### 1. Dependency picker (`GET /v1/tasks/:taskId/dependency-candidates`)

- Requires `task.write`, the same action as adding a dependency. The company comes from the
  source task read under RLS, never from the caller. A task of another company or tenant is not
  a candidate, even by exact id; adding one is still a 404 from the dependency command.
- `q` is one exact task id (case-insensitive) or up to eight words that must all appear in the
  title (`ILIKE`, metacharacters escaped). Without `q`, every candidate is listed.
- Excluded in SQL before the page is cut: the source task, tasks it already waits for, and tasks
  that already wait for it directly or transitively (a recursive walk over
  `task_dependencies`), because adding one would close a cycle.
- Newest first, keyset on `(created_at, id)`. The HMAC cursor is bound to the tenant, the source
  task and the lower-cased query, so it cannot be replayed against another task or search.
- Each candidate carries its title, state, project id and name, and `sameProject`. The page shows
  the project beside every result.
- A closed source task (`accepted`, `cancelled`) is a 409 from the picker as well as the command.
- The picker only offers. `POST /v1/tasks/:taskId/dependencies` is unchanged and remains the
  only write. It re-checks company scope, terminal source state, duplicates (unique index) and
  cycles (recursive check plus the `task_dependency_acyclic` trigger), so a cycle or an edge
  added in another session after the picker opened is refused with 409. Dependencies owned by a
  capability request keep their workflow (CAP-005). They are existing edges, so they are never
  offered and still cannot be removed here.
- Web: the fixed select is replaced by a debounced, paged combobox (`DependencyPicker`, the same
  pattern as the requirement link picker). The chosen task is submitted through the existing
  `addDependencyAction` with a fresh idempotency key per choice.

### 2. `knowledge` kind in tenant search

- `SEARCH_KINDS` gains `knowledge`, gated by `knowledge.read` (every role, auditors included).
- The query reuses the knowledge store's rules (`KnowledgeService`): only `current` and `stale`
  items (`ORDINARY_STATUSES`). Restricted items appear only for owners and admins
  (`seesRestricted`), and the row policy enforces the same. Both filters are in the `WHERE`
  before ranking, `LIMIT` and `OFFSET`, so a hidden item never takes a slot, shifts a page or
  makes a `nextCursor` appear. An exact id is matched under the same filters, so the id of a
  restricted, superseded or invalidated item finds nothing.
- Text matches the title (exact, then prefix, then contains, as for other kinds) or, ranked as
  `contains`, the existing `search` tsvector over title and body (`websearch_to_tsquery`,
  GIN index from migration 0011). Ties go to the most recently changed item, then by id. No
  migration: this uses the existing columns and indexes.
- A result's `context` names its company, and its project or application when the item is
  scoped to one. A new `knowledge` field (null for every other kind) carries the item's kind,
  provenance and freshness (`knowledgeProvenance`, the same as knowledge search hits). The
  palette labels a stale item "Stale: re-check its source" and an expired one "Expired" in words.
- Opening a result goes to `/t/:tenant/c/:company/knowledge/:id`, a new read-only page. It reads
  `GET /v1/knowledge/:id` as the viewer on every visit, so classification and tenant are checked
  again when the item is opened. An item of another company under that address is not found. An
  item superseded or invalidated since it was found is still shown, with a notice saying so and
  a link to the newer version or the invalidation reason, so it never passes as current.

## Consequences

- Any task of the company can be chosen as a dependency, and tasks with one title are told apart
  by project. The rules for adding a dependency did not change.
- Knowledge is one more kind in the palette, under the same visibility rules as the Knowledge
  page. A member's results, cursors and exact-id lookups do not reveal that restricted items
  exist.
- Tenant-wide knowledge matching combines the GIN index with a title `ILIKE`, so it may scan a
  tenant's ordinary knowledge rows. The search statement timeout (2 s) still applies. A trigram
  index can be added later if timings call for it.
