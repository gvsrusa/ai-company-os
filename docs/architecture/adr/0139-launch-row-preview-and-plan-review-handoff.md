# ADR-0139: Preview each plan launch row as selected, and hand a ready plan to a teammate

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api (planning, operations), contracts, database, worker (push planning), web
- **Amends:** ADR-0133 (tested revisions in plan launch), ADR-0062 (plan launch), ADR-0095 (ready
  plans in the work queue), ADR-0101 (plan-ready push), ADR-0112 (push record lookup)
- **Requirements:** LIF-003, RUN-013, ORG-001, NFR-003

## Context

1. **The launch sheet previewed the wrong selection.** The "Authorize execution" sheet let a
   founder pick an employee and a repository per task, but it read run readiness and the passing
   baseline check for the first employee and the attached repository only. Choosing an employee
   on a private pool could leave the platform worker's check on screen, offered as the revision
   to start from. The launch refused it safely (ADR-0133), but the founder could not see that
   before submitting.
2. **A ready plan could not be covered by a teammate.** A ready plan's queue item went to its
   creator while they could apply plans, otherwise to owners and admins (ADR-0095). When someone
   else covered the project for a day, there was no way to move the review to them, and the
   plan-ready push (ADR-0101) went only to the creator.

## Decision

### 1. One launch row previewed at a time, for what is selected in it

- **Endpoint.** `GET /v1/plan-drafts/{draftId}/launch-preview?taskId&agentId[&repositoryId]`
  (`company.read`). Read-only: the proposed repository is **not** attached and nothing is
  recorded. The task must be one the applied draft created; an employee of another company,
  another tenant's draft and an unknown task are 404.
- **Answer (`PlanLaunchPreview`).** The task version, employee and repository it describes; the
  execution environment (platform worker, or the pool and its name) from the run preview
  (RUN-013); whether the task waits; the first blocking reason (a proposed repository that is not
  of the task's project or comes after the task's first run, then the run preview's blocking
  reasons); and the tested revision it may start from now, or `testedNote` saying why not.
- **Tested revision.** `BaselineCheckService.selectionView` takes an optional proposed repository.
  A revision is offered only for a row that would start now (a waiting row never), for a caller
  with `run.start`, with no blocking reason, from the latest check of that repository on that
  employee's execution environment that completed, passed and is current at the provider head.
  Because checks are per repository and environment (ADR-0118), a second employee on the same
  pool is offered the same check, exactly as the launch validator (ADR-0128) accepts it.
- **Web.** `LaunchRows` (client) renders each row's employee, repository, repair choice and the
  preview. Changing either selection re-reads **that row only**, clears the row's pin at once and
  shows "Checking …" while it loads. A per-row gate (`PreviewGate`) shows only the latest
  request's answer, and only when it names the asked task version and employee, so an earlier,
  slower answer never restores a pin. The form sends the check id as the pin's value; the server
  action passes it on and the API still reads the head before the transaction and re-checks the
  pin inside the item's savepoint (ADR-0133). The table's Execution column uses the same preview.

### 2. Hand off plan review

- **Record.** Migration 0125 adds `plan_review_assignments`: append-only rows (tenant, company,
  draft, draft version, `revision`, assignee, previous assignee or null for owners/admins,
  `assigned_by`). The database accepts a row only while the draft is ready at that version, as
  the next revision of the draft (so two handoffs from one read cannot both stand), and only for
  an active member whose role may apply plans. Rows are immutable; FORCE RLS for active members;
  inserted as the actor themselves.
- **Routing.** The latest assignment names who the queue item waits for while that person may
  apply plans (`task.write`, active); otherwise owners and admins (`assignee_ineligible`). With no
  assignment the ADR-0095 rule stands. Authorship (`created_by`) and apply permission are
  unchanged: anyone who may apply plans still can.
- **API.** `GET /v1/plan-drafts/{draftId}/review` (who it waits for, how, whether the caller may
  hand it off, and eligible candidates) and `POST /v1/plan-drafts/{draftId}/review-handoffs`
  (`task.write`, If-Match draft version, body `{assigneeId, expectedRevision}`). The draft row is
  locked, so a handoff serializes with apply, edits and other handoffs: not ready is 409, a stale
  version or revision 412, a caller who is neither the current recipient nor an owner/admin 403,
  a recipient who is not an active member here with `task.write`, or already the recipient, 409
  `plan_reviewer_ineligible`. The handoff is audited (`plan_draft.review_handed_off`) and
  announces `PlanReviewHandedOff`.
- **Dismissal per episode.** `plan_draft_queue_dismissals.assignment_revision` (existing rows 0)
  is part of the key; a dismissal hides the item only in the assignment revision it was made in,
  so a handoff back brings the item back. The dismiss body may carry `assignmentRevision`; a
  dismissal made after a later handoff is then 412. The dismissal locks the draft too.
- **Push.** The worker plans a `plan_ready` delivery for the handoff's recipient only, with the
  episode `plan:<draft>:<planning run>:review:<assignment>`. The sender treats the generation's
  episode as current only until the first handoff, and a handoff's only while it is the latest,
  so a pending or retrying push to a former recipient (or to an earlier handoff's recipient) is
  skipped, never misrouted. The existing `plan_ready` opt-in applies.
- **Web.** A ready draft shows "Review waits for …" with how it got there, and **Hand off plan
  review** (current recipient, owner or admin) with a teammate picker.

## Consequences

- The launch sheet no longer shows a check for an employee or repository that is not selected;
  previews cost one request per changed row.
- A ready plan has one clear holder at a time; handoffs are a history, not an overwrite.
- `PlanReady.creator` now means "routed to the caller personally" (creator or assignee).
- No change to how a plan is applied, launched or cancelled.

## Not done

- The work queue item does not yet carry the assignment revision, so the home page's Dismiss sends
  none (the server binds it to the current revision under the draft lock).
- No push is sent to owners and admins when an assignee loses eligibility (the fallback appears in
  their queue, as for a creator who lost eligibility).
