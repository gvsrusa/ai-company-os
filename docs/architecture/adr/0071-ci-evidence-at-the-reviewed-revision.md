# ADR-0071: CI evidence at the reviewed revision

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** integrations, api, database, contracts, web
- **Requirements:** INT-002 (GitHub pull requests and checks), LIF-009 (release trace),
  NFR-002 (tenant isolation)

## Context

`getChecks` read one page of 100 check runs. When a commit had more, a failing run on page two
was never seen, and the pull request showed green. Evidence deduplication hashed only the
returned runs. Two heads with identical runs produced the same digest, so the second head got no
evidence of its own. The refresh also read the pull request, then its checks. If someone pushed
or force-pushed between the two reads, the old head's checks could be stored against the new
head.

## Decision

1. **Paged, bounded read of the exact head.** `getChecks(owner, repo, sha, budget?)` reads
   `GET /repos/{o}/{r}/commits/{sha}/check-runs?per_page=100&page=N` page by page. The budget is
   at most 10 pages and 20 s (`DEFAULT_CHECK_READ_BUDGET`). No new page starts after the time
   runs out. The result reports one of three coverage values:
   - `complete`: every run GitHub reported was read.
   - `truncated`: the budget ran out, the listing ended short of `total_count`, `total_count`
     changed between pages, or a run appeared on two pages. A shifting list can hide runs.
   - `unavailable`: a page failed or was malformed. Bad credentials (401) still throw.

   Runs that GitHub attributes to another `head_sha` are dropped. Every run keeps GitHub's
   check-run `id`.
2. **A partial read is never green.** `summarizeCheckRead` returns the usual summary only for a
   complete read. A partial read returns `failure` when it saw a failed run. Otherwise it returns
   the new status `incomplete`. Migration 0057 enforces the same rule in the database:
   `checks_status IN ('success','neutral')` requires `checks_completeness = 'complete'`.
3. **The pull request records what the read covered (migration 0057).** `pull_requests` gains
   three columns:
   - `checks_head_sha`: the commit the runs were read for.
   - `checks_completeness`: the coverage value. It is NULL until the first read, and
     `checks_head_sha` is NULL exactly when it is.
   - `checks_total`: GitHub's `total_count`.

   The `PullRequest` contract exposes them as `checksHeadSha`, `checksCompleteness` and
   `checksTotal`. `CheckRun` gains `id`. `GET /v1/pull-requests/:id` (`project.read`) returns the
   pull request as last read.

   Existing rows are backfilled from what they contain:
   - Every read row is attributed to its stored head.
   - Fewer than 100 runs means the read was `complete`.
   - Exactly 100 runs may have hidden a second page. Those rows become `truncated`, and a stored
     success or neutral becomes `incomplete`.
4. **The head is part of the evidence.**
   - A `ci_check` evidence summary contains `{status, headSha, completeness, observedRuns,
     reportedTotal, runs}`. Its `content_sha256` covers all of it, so identical runs on two heads
     produce two evidence records. Re-reading the same head with the same result adds nothing.
   - Evidence is written only for `success` and `failure`. A partial read can produce failure
     evidence. It can never produce success evidence.
   - Each evidence record has one immutable `ci_check_observations` row. It holds the tenant,
     company, evidence id, pull request, head, status, coverage, the counts, the GitHub
     check-run ids and the digest. It is unique per `(tenant_id, pull_request_id,
     content_sha256)`. A CHECK repeats the rule that success requires a complete read.
   - Composite `(tenant_id, company_id, …)` foreign keys point to `evidence_records` and
     `pull_requests`. ENABLE and FORCE RLS apply, with the same runtime policy as
     `evidence_records` (`auth.current_tenant_id()` AND `auth.is_active_member()`). The runtime
     role may only SELECT and INSERT.
5. **The head may move during a refresh.** After reading checks, the refresh reads the pull
   request again. If the head moved, it reads the checks of the new head once. If the head moved
   again, the refresh attributes nothing: it stores the newest head with `incomplete` /
   `unavailable`, no runs and no evidence. Checks are therefore only ever stored against the
   head they were read for. Refreshes are ordered by when they started: `observed_at` is the read
   start, and the update applies only while the stored `observed_at` is not newer. An older read
   that finishes later changes nothing and records no evidence.
6. **Reviewers see coverage wherever they see CI status.** A shared component
   (`components/ci-checks.tsx`) shows the status badge (green only for complete success), the
   coverage sentence ("Partial read: 100 of 150 check runs. Success cannot be established.") and
   whether the checks were read at a commit other than the head under review. It is used in:
   - the task Evidence tab: the pull request panel, plus the coverage of each `ci_check`
     evidence row;
   - the merge approval detail, which compares against the approved head;
   - the release comparison panel;
   - the deployment trace;
   - the requirement page;
   - the refresh confirmation.

## Consequences

- A pull request with more than 1,000 check runs, or one GitHub is slow to list, is shown as
  `incomplete` and is never shown as green. A person can still see any failure the read found.
- Each refresh makes one extra pull-request read, plus a second check read when the head moved.
- The first refresh after upgrading writes a new evidence record even when the runs did not
  change, because the digest now covers the head and the coverage. Earlier records stay as they
  were. Their coverage is shown as "not recorded".

## Tests

- `packages/integrations/src/integrations.test.ts`: paging to a failure on page two, the page
  budget, a failed later page with and without an observed failure, a listing short of its
  total, a moving total, a shifted list, a run of another commit, 401.
- `tests/integration/ci-check-coverage.api.test.ts` (a local GitHub stand-in, real PostgreSQL and
  Keycloak):
  - 100 passing runs and 1 failing run: the failure is observed.
  - Identical summaries on different heads are separate evidence, and a re-read adds nothing.
  - A head that moves mid-read is not credited with the old head's checks.
  - A head that keeps moving gets no checks attributed.
  - A truncated listing and an unavailable page are incomplete and record no evidence.
  - The database refuses green without a complete read, and observations are immutable.
  - Another tenant gets 404 on read and refresh and sees no observations through RLS; an auditor
    can read but not refresh.
- `tests/migrations/ci-check-coverage.test.ts`: the backfill, and FORCE RLS restored.
