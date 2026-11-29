# ADR-0138: Lossless, project-aware "Needs attention" pages, and the first deliverable on Home

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api, contracts, web
- **Amends:** ADR-0051 (the work queue), ADR-0112 (the push sender's one-record lookup), ADR-0094
  and ADR-0108 (the first-deliverable checklist)
- **Requirements:** OPS-002, WORK-002, RUN-013
- **Decision maker:** founder (pre-approved implementation, 2026-11-29)

## Context

The work queue lets two items share one record: a staging invalidation beside a deployment's
check (ADR-0089), an unavailable reviewer beside the task's other item (ADR-0094) and provider
questions beside a capability approval (ADR-0117, ADR-0130). Its cursor carried only
`waitingSince` and the record id. When two items of one record had the same timestamp and a
page ended between them, the next page skipped the second item. Home also offered company and
kind filters but not the project filter the API already took. The service read the whole
tenant's queue before it applied the filters.

Separately, once a project exists its first-deliverable checklist lives on the project's Tasks
tab. A founder returning after connecting a repository, waiting for a baseline or asking a
teammate to review had to find that project again.

## Decision

### 1. One total order for the queue and its continuation

Items are ordered by `(waitingSince, record id, kind)`. One record never has two items of the same
kind, so this order is total. The cursor is a signed position `{ts, id, k}` (`CursorCodec.seal`).
It is bound to the tenant, the reader and every filter (`work-queue.v2:<tenant>:<user>:<company>:
<project>:<kind>`). A cursor from another reader, with a changed or dropped filter, from before
this change, or altered in any way is refused with `invalid_cursor` (400).

### 2. Which kinds win a shared slot stays as before

`collect` still adds items in its fixed order, and the first item for a slot wins. Two slots are
shared by several kinds of the same record:

- task: `task_review`, `failed_run`, `blocked_task`, `failed_handoff`, `rework_requested`
- plan draft: `plan_ready`, `plan_failed`

Every other kind has a slot of its own. Reading one kind (the `kind` filter, or the push sender's
`item(kind, record)`) also reads the kinds before it in its slot. The kind filter then applies
after de-duplication. So a filtered list and the one-record lookup never show an item that the
unfiltered list replaced, whatever the source predicates allow to overlap now or later.

### 3. Filters move into the source queries; continuation and limit stay last

Company and project predicates are pushed into the source queries that take them: the company and
project name maps, task reviews, failed and blocked tasks (`stranded-work.ts`), unavailable
reviewers (`review-authority.ts`), live production deployments (company) and ready migrations.
Every item is also checked against the filters before it takes a slot. One record has one company
and one project, so filtering never changes which kind wins a slot.

The continuation predicate is **not** pushed into the source queries. A source query that dropped
the winning item of a shared slot, because it sorts before the cursor, would let a losing item
from the same slot appear. The continuation and the page limit therefore apply after eligibility
and de-duplication. Sources owned elsewhere (plans, provider questions, failed handoffs and rework
in `packages/database`) are filtered in memory before they take a slot.

### 4. Home: a project filter

The Home filter form gains **Project**, which the cursor links keep. With a company selected, the
options are that company's projects. Otherwise they are the projects named on the current page of
the queue, labelled with their company.

### 5. "Continue first deliverable" on organization Home

`GET /v1/tenants/{tenantId}/first-deliverable[?project=]` (`project.read`; contract
`FirstDeliverableResume`) works in two steps.

1. One small query reads the candidates: projects that are not archived and have no human
   acceptance of any of their tasks. This is the checklist's own activation rule, and an
   acceptance from before receipts were kept counts. Candidates are listed newest activity first
   (the project or one of its tasks), at most 25, with `more` when there are others.
2. The checklist is then read for one project only, through `CodingSetupService.project`. That is
   the requested candidate, or by default the most recently active one. The response carries
   `done`, `total`, `delivering` (as the Tasks tab titles it) and `next`: the first step to do,
   else the first one waiting. `next` is exactly the checklist's step, with its `nextAction`,
   `permitted` and links.

If the requested project is visible but not a candidate and was accepted, `accepted` names its
first acceptance: the task, who accepted it and when. Home then says that a teammate accepted it
and moves on to the next candidate. The same happens when an acceptance lands between the two
reads. A project id the caller cannot see is `not_found` (404), whether it belongs to another
tenant or does not exist. Home then falls back to the default.

Everything is recomputed on every read, so an acceptance, a cancelled attempt or a replacement
run changes what Home shows. Nothing is stored. Opening Home starts no check, no run
authorization and no run: the checklist's run preview is read-only (RUN-013). A passing baseline
check, a succeeded run or an open pull request with green checks never completes onboarding.

Home shows a flat **First deliverable** section above "Needs attention". It contains:

- the project as "Company › Project";
- its progress;
- the next step, its evidence and, when the reader may not take the step, who can;
- a **Continue first deliverable** link to the Tasks tab's checklist (`#setup-h`).

With several projects in setup, a "Project in setup" select (by company and project name) chooses
another one (`?setup=`). The section is absent when no project is in setup.

## Consequences

- Paging is lossless for coexisting items. Clients holding a cursor from before this change get
  `invalid_cursor` once and start again from the first page.
- A kind-filtered read of a task kind also reads the earlier task kinds of its slot. This costs a
  few more queries, which are narrowed to one record for the push sender.
- No migration is needed.

## Verification

- `tests/integration/work-queue-pagination.api.test.ts` covers the following:
  - two kinds of one record with an identical timestamp, paged at size 1, each seen exactly once;
  - a project's item behind a larger backlog, found on the first filtered page, and the paged
    project slice equal to the whole list's slice;
  - the list and `item` compared before and after a reassignment, including a stale `If-Match`
    (412), with `expectQueueParity`;
  - a cursor refused for another reader, for a changed or dropped company, project or kind filter,
    and when altered.
- `tests/integration/first-deliverable-home.api.test.ts` covers the following:
  - an organization from empty, to a company, to a project;
  - two identically named projects in different companies;
  - a failed first attempt, a replacement run, a green pull request and a passing baseline check,
    none of which complete onboarding;
  - the review step for the creator, for the teammate who may review and for an auditor;
  - a teammate's acceptance in another tab, a cancelled attempt and a pre-receipt acceptance;
  - another tenant's or an unknown project id (404) and malformed input (400);
  - a check that Home created no run, run authorization or baseline check.
