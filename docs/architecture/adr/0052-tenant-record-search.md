# ADR-0052: Tenant record search for the command palette

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, contracts, web
- **Requirements:** NFR-002 (tenant isolation); command palette (docs/design/enterprise-ui.md (removed 2026-12-05; see git history))

## Context

The command palette ("Search or jump to…") listed only workspace pages, companies, company
sections, projects and the decisions waiting for the person. It loaded those with one projects read
per company. A person could not find a task, objective, application, interface, approval or
deployment by name, or open a record from an id pasted out of a log, a URL or a message.

## Decision

1. **One read endpoint.** `GET /v1/tenants/:tenantId/search?q=&kind=&cursor=&limit=` returns
   `SearchPage` (`packages/contracts/src/search.ts`): `{kind, id, title, match, context, updatedAt}`
   per result. `kind` is one of `company`, `project`, `objective`, `task`, `application`,
   `interface`, `approval`, `deployment`. `context` holds the company, project and application
   names and ids that tell two results apart. The web builds each link from `kind` and `id`.
2. **Visibility.** The route requires `company.read`, so the tenant guard applies: a non-member
   or suspended member gets the uniform 404. All queries run as the caller inside `withTenantTx`
   under RLS. Each query also filters `tenant_id` explicitly and joins its context through the
   composite `(tenant_id, id)` keys. A kind is searched only when the caller's role holds the
   read action its own page declares: `project.read` for projects and tasks, `catalog.read` for
   applications, interfaces and deployments, `approval.read` for approvals, and `company.read`
   for the rest. A result is therefore always a record the caller can open. Today every person
   role holds all four actions, so the filter takes effect only if the matrix changes.
3. **Exact id.** When `q` is a UUID, the search looks up that id in every kind. It returns only
   records the caller can see, with `match: "exact"`. An id from another tenant returns an empty
   page, never a 403, so the response does not show whether the id exists.
4. **Ranking.** Matching is case-insensitive on the name or title. `exact` (the whole title)
   ranks before `prefix`, and `prefix` before `contains`. Within a tier, results are ordered by
   most recent `updated_at` (`created_at` for interfaces, which have no `updated_at`), then by
   id. `%`, `_` and `\` in `q` match literally (`ESCAPE '\'`). A deployment's title is
   `application · environment · revision[0:7]`. An approval's title is the same code-derived
   title the approval center shows. That title does not exist in SQL, so approvals are matched
   in the API over the caller's **200 newest** approval requests.
5. **Bounds.** `q` is trimmed, 2–200 characters. `limit` is 1–25 (default 20). With no `kind`,
   each kind contributes at most **5** results, so one busy kind cannot crowd out the rest, and
   there is no cursor. With a `kind`, an HMAC-bound cursor (`CursorCodec`, scoped to tenant,
   kind and lower-cased query) pages through that kind's ranked list. The cursor is an offset
   capped at 100. Past that, the person should refine the query. Each search transaction sets
   `statement_timeout = 2s`. A cursor without `kind` gets a 400 `validation_failed`. A cursor
   for another query or kind gets a 400 `invalid_cursor`.
6. **No new indexes.** Matching uses `ILIKE '%q%'` on tenant-filtered rows with bounded limits
   and the existing `(tenant_id, …)` indexes. Expected per-tenant sizes are small (thousands of
   records). If a tenant outgrows this, the next step is a `pg_trgm` GIN index per searched
   column (`CREATE INDEX … USING gin (lower(title) gin_trgm_ops)`), not a separate search
   service.
7. **Palette.** The palette keeps its static places ("Go to", filtered on the client). After
   200 ms without typing, and once at least 2 characters are entered, it also calls the
   `searchRecords` server action. The results appear grouped by kind label, with loading,
   "No matches" and error states. When a static place is also a search result, it is listed
   once, under its kind.

## Consequences

- One request replaces the palette's per-company project fan-out for anything beyond the static
  places.
- Approval matching covers only the 200 newest requests. Older requests remain reachable through
  the approvals pages and by exact id.
- Adding a kind means adding one `SELECT` in `apps/api/src/search/search.service.ts`, a route
  prefix in `apps/web/src/app/palette-actions.ts` and an enum value in the contract.
