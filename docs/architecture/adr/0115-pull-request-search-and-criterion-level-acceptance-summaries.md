# ADR-0115: Pull request references in the tenant search, and criterion-level acceptance summaries

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api, contracts, web
- **Amends:** ADR-0052 (tenant search), ADR-0095 (exact identifiers), ADR-0032 / KNW-005
  (automatic knowledge from accepted work), ADR-0073 (acceptance receipts), ADR-0105
  (per-criterion assessments)
- **Requirements:** NFR-002 (tenant isolation), KNW-005, INT-011 (tracked pull requests)

## Context

1. **Pull requests were missing from search.** Teammates hand over `owner/repo#42` or a pull
   request URL. The tenant search already resolves run ids, build revisions, digests and
   requirement keys, but the pull requests the product tracks and refreshes were not a record
   kind. A founder had to find the task by hand.
2. **The acceptance summary separated criteria from evidence.** ADR-0105 records, per frozen
   criterion, `supported` (with the cited evidence) or `unassessed`. The knowledge summary
   written on acceptance (KNW-005) still printed the criteria, then one evidence list. A person
   or agent who found that summary through search could not tell which citation supported which
   criterion.

## Decision

### 1. `pull_request` search kind

- `SEARCH_KINDS` gains `pull_request`, read with `project.read` (the pull request read and its
  task page). It is identifier-only. It is found by:
  - its record id (`identifier: 'id'`);
  - its GitHub URL `https://github.com/<owner>/<repo>/pull/<n>`, optionally `www.`, a trailing
    slash, the `files`/`commits`/`checks` tab, a query or a fragment (`identifier: 'url'`);
  - `<owner>/<repo>#<n>` (`identifier: 'reference'`);
  - a bare `#<n>` (`identifier: 'number'`), which returns every visible pull request with that
    number, so the caller picks by repository and project.
- Owner and repository follow the stored repository patterns. They match the stored repository
  identity case-insensitively, as GitHub does, never the stored URL text. The number is
  1..2³¹−1. Anything else, including `http://`, other hosts, issue URLs and `#0`, is not a
  reference and stays title text.
- Only the `pull_request` kind reads a reference. Every other kind keeps treating the same text
  as title text, as before. A task titled "Fix #42" is still found by `#42`, ranked after the
  identifier matches. Exact-SHA, digest, id and requirement-key behaviour is unchanged.
- Rows come from `pull_requests` joined through the composite `(tenant_id, company_id, …)` keys
  to repository, task, project, company and the repository's application, inside `withTenantTx`.
  The explicit tenant filter applies, and RLS on every table applies on top (tenant and active
  member). Nothing is fetched from GitHub. An untracked pull request is not found and causes no
  request.
- `SearchResult.pullRequest` (`SearchPullRequest`, null for other kinds) carries the repository,
  number, URL, last observed `state` and `checksStatus`, `observedAt`, `needsRefresh`, and the
  task id and title. `updatedAt` is `observedAt`. Order: newest observation first, then id.
- With `kind=pull_request`, the paging cursor is bound to the tenant, kind and the normalized
  reference (`<owner>/<repo>#<n>` lowercased, or `#<n>`). Other kinds keep the lowercased `q`.
- Web palette: a "Pull requests" group. The label is `owner/repo#n: <task title>`. The hint
  gives the company, the project, the state with its age ("Merged, read 2 h ago"), "GitHub
  reported a change since" when flagged, and what matched. The result opens on the task at that
  pull request (`/t/:tenant/task/:task#pr-:id`). The input placeholder mentions pull requests.

### 2. Criterion-level acceptance summaries

- `KnowledgeIngestService.taskAccepted` takes the receipt written earlier in the same acceptance
  transaction (one added argument at the call site in `runtime.service.ts`). When the receipt is
  present, it uses the receipt's frozen criteria and task version, and reads that transition's
  assessment and evidence rows.
- Body:
  - `Decision: acceptance <transition> of version <n>, receipt at /t/<tenant>/task/<task>#receipt-h`,
    a link back to the decision. Without a receipt, only the task link.
  - With assessments, the header says how many criteria are supported and how many are
    explicitly unassessed. Each criterion is numbered by position, so identically worded
    criteria stay apart. Under each criterion is either `Supported by cited evidence:` with each
    record it names (type, origin, URI, digest, observation time, evidence id), or
    `Unassessed: the reviewer recorded that they did not assess it.` A position with no row
    would read `No assessment recorded for this criterion.`
  - With no assessment recorded, the criteria stay a plain list, and the header says that the
    cited evidence supports the acceptance as a whole, not a named criterion.
  - The evidence section keeps its ADR-0073 header (`Evidence (n; the reviewer cited k):`). It
    then lists `Cited by the reviewer:` (each `[cited]`) and, separately,
    `Linked to the task, not cited by the reviewer:`. Uncited evidence never appears under a
    criterion.
- The existing rules are unchanged:
  - no linked evidence means no summary;
  - ingestion runs behind a savepoint, and a failure is recorded and never fails the human
    acceptance, its receipt or its assessments.
- The knowledge item page's "Recorded from" link opens the task at its acceptance receipt.

## Consequences

- No migration. Lookups use the existing `UNIQUE (tenant_id, repository_id, number)` and
  primary keys. Tenants track few pull requests, so a bare `#n` scan within one tenant is
  bounded by the same 2 s statement timeout as every search.
- Summaries written before this ADR keep their old layout. Knowledge items are immutable, and
  nothing is backfilled.
- A long assessed summary is larger, because evidence can be listed under several criteria. It
  is still bounded by the 50 KB body limit, and past that limit the ingestion failure path
  applies, as tested.

## Tests

- `tests/integration/pull-request-search.api.test.ts`: URL, tab, fragment and case variants;
  `owner/repo#n`; the record id; one number in two repositories and projects; a task title that
  contains `#42`; untracked, malformed and unrelated URLs with zero GitHub requests; cursor
  bound to the reference and kind; one repository identity in two tenants; a non-member gets
  404; a suspended member gets 404.
- `tests/integration/acceptance-summary-criteria.api.test.ts`: mixed assessments with uncited
  evidence on the same task; one citation supporting two criteria; a receipt with citations but
  no assessments; an acceptance without evidence; an ingestion failure leaving the acceptance and
  its assessments intact.
- `apps/api/src/search/identifier.test.ts`: reference parsing.
