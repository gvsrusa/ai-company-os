# ADR-0158: Register an application for the checklist's project, tracker conflicts in My Work, and plan-review exchanges in company catch-up

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api (work, catalog, operations), contracts, web
- **Amends:** ADR-0094 (first-deliverable checklist), ADR-0144 (Home setup links), ADR-0042
  (tracker sync), ADR-0051 and ADR-0138 (work queue), ADR-0110 and ADR-0135 (company changes),
  ADR-0153 (plan-review answers)
- **Requirements:** WORK-002, WORK-003, LIF-003, NFR-002
- **Decision maker:** founder (pre-approved implementation, 2026-11-29)

## Context

1. **Registration lost the project.** The first-deliverable checklist knows which project needs
   an application, but its **Register an application** action targeted the company and opened the
   Portfolio. The founder had to choose the owning project again, from a picker that lists only
   the first 100 projects, and then landed on the new application instead of the next checklist
   step.
2. **Tracker conflicts were only reachable by link.** An open GitHub Issues sync conflict stops
   further sync of its link (ADR-0042). The API lists conflicts per link, so an owner or admin who
   could resolve one had to know which task to open.
3. **Plan-review exchanges were invisible in catch-up.** ADR-0153 keeps a handoff's question and
   its answer together on the draft, but a teammate returning after a day away had to open drafts
   one by one to learn which planning decisions moved.

## Decision

### 1. Registration keeps the project

- The checklist's `register_application` next action now targets the project it judged
  (`{ type: 'project', id }`), not the company. The permission result is unchanged
  (`catalog.write`; an auditor is told who may).
- The web opens `/t/:tenantId/c/:companyId/portfolio/register?project=:id` for that target (a
  company target, from an older answer, still opens the Portfolio). The page reads the project
  directly (`GET /v1/projects/:id`, however many projects exist) and refuses one of another
  company (404). The owning project is fixed by the page, never a form field; the product is the
  founder's explicit choice (a "Choose a product" placeholder when there are several) and is
  kept when the server refuses the form. Opening the page reads only.
- `GET /v1/companies/:companyId/applications` accepts `project` (`ApplicationListQuery`): only the
  applications that project owns, cursor bound to the filter. The page lists what the project
  already owns, so a teammate's registration in the meantime is visible and the founder decides
  whether another is needed; several applications per project remain legitimate.
- Submitting posts the existing create (`POST /v1/companies/:companyId/applications`), which
  rechecks the project (composite FK: one of this company's, else 404) and `catalog.write`, and
  returns to `/t/:tenantId/p/:projectId?tab=tasks#setup-h`, where the refreshed checklist names
  the applications the project actually owns. The Portfolio's general form is unchanged.

### 2. Tracker conflicts in My Work

- New work-queue kind `tracker_conflict`, for owners and admins (`tracker.resolve`), one item per
  **stored conflict**: `record { type: 'tracker_conflict', id: <conflict id>, title: <task
  title> }`, the task's company and project, `waitingSince` = `detected_at`, actor "admins and
  owners", and `tracker { conflictId, conflictVersion, linkId, taskId, issueNumber, issueUrl,
  repository, reason }`. A later conflict on the same link is a new id and a new item with its
  own waiting time.
- The source joins `tracker_conflicts` (open) through its link and task under the caller's RLS;
  company and project filters are in the query, the one-record lookup (`WorkQueueService.item`)
  uses the same code path, and the item takes its own slot (ADR-0138). Reading never calls
  GitHub. Resolving the conflict removes the item at once.
- The link is `{ resource: 'task', tab: 'evidence', anchor: 'tracker_conflict' }`, which
  `queueLinkPath` maps to `/t/:tenantId/task/:taskId?tab=evidence#conflict-<conflict id>`: that
  conflict's side-by-side versions and its resolution form. Submission keeps the resolver's
  version (If-Match, 412) and provider-state checks. The issue's text stays on the task page,
  marked untrusted; the item names only the reason and the issue reference.
- Not pushed (no opt-in); the push text table lists the kind for completeness.

### 3. Plan-review exchanges in company "Changes since"

- Two new entry kinds, read from immutable rows only:
  - `plan_review_requested` (source `plan_review_question`, id = the question's assignment): a
    handoff whose note is set. Actor: who asked; detail: objective, draft, assignment, who was
    asked and the plan version it was asked at.
  - `plan_review_returned` (source `plan_review_answer`, id = the answer): the answer and the
    return assignment committed with it, as **one** entry. Actor: who answered; detail: who
    received the plan back, the reviewed version and the version the question was asked at.
- Subject `plan_draft` (title: the objective's current title), project = the draft's project.
  Question and answer text never enter the feed; the entry links to
  `/t/:tenantId/o/:objectiveId?draft=:draftId#exchange-<assignment id>`, where the authorized
  draft page shows the exchange. A handoff without a question, the return assignment, edits,
  application and cancellation add no entry and change none: versions and participants are as
  recorded. A refused or rolled-back answer has no row, so there is no return entry.
- The feed's window, cursor, project filter and per-reader review marks apply unchanged; the new
  source types are appended to the review-token index so earlier tokens stay valid
  (`change_reviews.source_type` already accepts any `[a-z_]` name, so no migration).

## Consequences

- No migration. Contracts: `ApplicationListQuery`; `WorkQueueKind.tracker_conflict`,
  `WorkQueueLink.tab: 'evidence'`, `anchor: 'tracker_conflict'`, `WorkQueueItem.tracker`;
  `ChangeKind`/`ChangeSource`/`ChangeDetail` for the two plan-review entries and subject
  `plan_draft`. The checklist's `register_application` target changes from company to project.
- Tests: `integration/register-application-from-home.api.test.ts`,
  `integration/tracker-conflict-queue.api.test.ts`, `integration/plan-review-changes.api.test.ts`,
  `apps/web/src/components/setup-actions.test.ts`, `apps/web/src/components/attention.test.ts`.
