# ADR-0094: Carry onboarding to the first accepted deliverable; name only reviewers who can decide

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, contracts, web
- **Amends:** ADR-0061 (one review rule), the RUN-013 coding checklist, ADR-0051 (work queue)
- **Requirements:** WORK-002, RUN-013, PRD activation metric (§ "Founder activation")
- **Decision maker:** founder (pre-approved implementation, 2026-11-28)

## Context

1. **The checklist stopped at the wrong milestone.** The project's coding checklist folded as
   "Coding is set up" once a coding run (`workspace_write`) had succeeded. That run may have
   changed no files, opened no pull request and left the task waiting for review. The PRD
   defines founder activation as the first real project deliverable **accepted**, so the
   founder was told they were done just as the step that matters most began.
2. **A review could be assigned to someone who cannot decide it.** Task create and edit
   checked a named reviewer only as an active member. That admitted an auditor, whose role
   lacks `task.review`. Once a reviewer is named, only that person may decide (ADR-0061), so
   the review became one nobody could accept. A reviewer suspended later caused the same
   problem, and nothing showed it.

## Decision

### 1. The checklist runs through the first accepted deliverable (no migration)

`GET /v1/projects/{id}/coding-setup` adds three steps after `run_preview`:

- **`inspect_result` (Inspect the result).** Judged on the latest coding run of the task being
  worked through: the activation task, or else the task of the project's latest coding run,
  unless that task was cancelled. A succeeded run is `done`. Its evidence says whether it opened
  pull requests (number and checks) or changed no files. It also gives the run's evidence count
  and links to the run, each pull request and the task's evidence tab. A queued or running run
  is `todo`, with the action _Follow the run_. So is a failed or cancelled run, with _Open the
  run_ and the failure reason. When a rework is newer than the latest run, the step is `todo`
  with _Start the replacement run_, the reviewer's reason and a link to the run sent back. Once
  the replacement run exists, the step is judged on it and says so.
- **`review_decision` (Review or request changes).** `todo` while the task is in review. Its
  evidence names who may decide under the one review rule (`reviewBasis`, through the new
  `eligibleReviewers`). The `review_task` action is permitted only when the caller has a review
  basis; otherwise its label says who can. If the named reviewer can no longer decide (§2),
  the step says so and offers `reassign_reviewer` to owners and admins.
- **`first_deliverable_accepted`.** `done` only when **project activation** exists: the first
  `task_transitions` row with `to_state = 'accepted'` and `actor_type = 'human'` for a task of
  this project. That row's receipt (ADR-0073/0080) decides attribution. `runId` is the
  receipt's `reviewed_run_id`. A pull request is named only when the receipt's `pr_selection`
  is `reviewed`. An acceptance without a receipt (made before receipts were kept) still
  activates the project, with `attribution: 'unspecified'` and no run or pull request. A
  succeeded run, passing checks, an opened pull request or an acceptance in a sibling project
  never activate it.

Once a coding run has started, `ready_task` and `run_preview` are judged on that first run
(`done`). What matters next is its result, not whether another task is ready. `ready` still
means "every prerequisite through `run_preview` is done". `CodingSetup.activation` carries the
milestone. Each step gains `links`, and subjects gain `run`, `task_evidence` and
`pull_request` (with `taskId`). The web panel stays open, titled "First deliverable" after the
first coding run, until activation. After that it folds under "First deliverable accepted"
with links to the task and the accepted run. Everything is read from existing records on
each request, so reloading picks up wherever the project is.

### 2. A reviewer must be able to decide the review

- **One role set.** `REVIEW_ROLES` is the set of membership roles holding `task.review`.
  `assertEligibleReviewer` (in `common/review-authority.ts`) requires an active membership in
  one of those roles. It refuses with `validation_failed` on `reviewerUserId`, naming the
  reason: auditor role, suspended, not joined, or not a member. Another tenant's user and the
  service principal both read as "not a member". Task create uses it, and so does task edit
  when the reviewer changes. An unchanged reviewer is not re-checked, so an edit never fails
  because of who was named before, and that person stays visible. The self-nomination and
  hand-off rules are unchanged: members cannot name themselves, and once a reviewer is named
  only that reviewer or an owner/admin replaces them.
- **The picker reads the same set.** `GET /v1/tenants/{id}/reviewer-candidates` returns the
  roles and the active members in them. The project's new-task form and the task's reviewer
  form offer only those people. The current value stays selectable.
- **Stranded reviews are visible and repairable.** `GET /v1/tasks/{id}/reviewer-assignment`
  returns `status` (`none`, `eligible` or `ineligible`), `reason`, `detail` and
  `mayReassign` (open task, `task.write`, and the caller is the reviewer, an owner or an admin).
  The task page shows the reason next to the reviewer and offers "Reassign review". The
  reassignment is the existing `PATCH /v1/tasks/{id}` with `If-Match`, so of two concurrent
  replacements the stale one gets 412. A new work-queue kind, `reviewer_unavailable`, lists
  each open task whose named reviewer is ineligible. It goes to owners and admins (actor
  `role: admin`, link anchor `reviewer`) and disappears once someone reassigns the review. It
  is not pushed.
- **Repair grants no authority.** Reassigning only changes the named reviewer. The decision
  still runs `reviewBasis`, so an owner who reassigns to someone else still cannot accept.

## Consequences

- The activation milestone reads one indexed query per checklist request (the first human
  acceptance of the project's tasks, joined to its receipt). Nothing new is stored, so there
  is no migration and history needs no backfill.
- The new `push.sender.ts` text entry exists only to keep the kind table complete.
  `reviewer_unavailable` has no push kind.
- Existing tasks that already name an auditor or a suspended member are not changed. They
  appear as repair items until someone reassigns the review.

## Verification

- `tests/integration/first-deliverable.api.test.ts`: real Temporal worker, Docker sandbox and
  a git fixture. It covers a no-change run reaching review, rework, a replacement run opening a
  pull request (still not activated), acceptance attributing the run and pull request, auditor
  progress and other-tenant 404. Arranged history covers an acceptance without a receipt, a
  sibling project's acceptance, and a failed run.
- `tests/integration/reviewer-eligibility.api.test.ts`: auditor, service principal,
  foreign-tenant and suspended reviewers rejected on create and edit, and an eligible reviewer
  accepted. It also covers the picker set, a suspension creating a repair item for owners only,
  the reason shown, an unrelated edit keeping the reviewer, a raced reassignment (200/412), the
  item disappearing, the repairer still unable to accept, an auditor demotion, and 404/400 for
  other tenants and bad ids.
- `apps/api/src/common/review-eligibility.test.ts`: the role set equals `task.review` holders,
  and each ineligibility reason.
