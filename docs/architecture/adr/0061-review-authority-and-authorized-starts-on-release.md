# ADR-0061: One task-review rule, and authorized work that starts when its last blocker clears

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, web
- **Requirements:** WORK-002, WORK-005, ORG-003, CAP-005, RUN-010, OPS-002, OPS-003
- **Amends:** ADR-0051 §task reviews, ADR-0058 §3 (who is notified of a review), ADR-0056 §run
  intents (when and how an intent is consumed)
- **Decision maker:** founder (pre-approved implementation, 2026-11-28)

## Context

1. **Two review rules drifted apart.** The work queue (ADR-0051), and through it browser push
   (ADR-0058), never offered a review to the task's creator. The acceptance check let the
   creator accept whenever no reviewer was named, and let anyone with `task.review` send work
   back. A solo founder who applied a plan (ADR-0059) is the creator of every task in it: they
   could accept the work but never saw it in "Needs attention" or as a push. In an organization
   with a second reviewer, the creator could still accept their own work.
2. **Run intents (ADR-0056) were consumed only when a person accepted or cancelled a
   dependency.** A task whose last blocker was a capability request that the provider delivered,
   or an edge someone removed, kept its authorization unused. Run readiness also counted the
   provider task of a delivered capability request as an open dependency, although the delivery
   had released the consumer task.

## Decision

### 1. Review authority: one rule, one function

`apps/api/src/common/review-authority.ts` `reviewBasis(alias, userId)` is a single SQL
expression over a `tasks` row; `taskReviewBasis`/`assertMayReview` wrap it for one task. A person
may accept or send back (rework) a task in review when they are an **active member whose role
holds `task.review`** (an auditor never may) and:

| The task               | Who may review                                                         | Basis            |
| ---------------------- | ---------------------------------------------------------------------- | ---------------- |
| names a reviewer       | that reviewer only (owners/admins may name themselves, as before)      | `named_reviewer` |
| names nobody           | any such member who did not create it                                  | `reviewer`       |
| names nobody, own task | its creator, **only while no other active member holds `task.review`** | `sole_reviewer`  |

The condition is evaluated at the moment of the decision or listing, like ADR-0050's sole
approver: the moment a second eligible member is active, the creator is excluded again; a
suspended or auditor member does not count. Nothing needs switching on or off.

The same expression decides:

- the acceptance and rework checks of `POST /v1/tasks/:id/transitions` (403 with a reason that
  says why; the transition's audit event carries `reviewBasis`, so a sole-reviewer acceptance is
  on record);
- the work queue's `task_review` items, and therefore browser push, whose sender sends only what
  the subscriber's own queue shows (ADR-0058 §3; a suspended subscriber is skipped as before);
- the approval center's `task_review.canDecide`;
- the project dashboard's `pendingReviews[].canReview` (new field), which the web's "Needs your
  attention" uses instead of re-deriving the rule from `createdBy`/`reviewerUserId`.

Design-concept reviews (DES-004: never the brief's creator) and merge/promotion approvals
(ADR-0033/0050) keep their own rules, as does the provider task a capability delivery accepts:
the delivery is itself the decision (CAP-007 — an owner/admin who is not the requester, with
provider evidence), and only a named reviewer other than the person delivering holds it in
review. The database trigger `tasks_reviewer_guard` still enforces
named-reviewer acceptance below the API; the creator condition is enforced by the API (no
migration).

### 2. Authorized work starts when its last blocker clears

**Effective open dependencies** (`apps/api/src/common/dependencies.ts` `openDependencies`) is the
one definition used by run readiness, the ready transition, run-intent authorization and
consumption, the dependents an acceptance lists, and capability delivery: every dependency whose
task is neither accepted nor cancelled, except the provider task of a capability request that
links the dependent and has been delivered (`published`, `consumer_integration`,
`verified_closed`).

`RuntimeService.startAuthorizedWork(trx, ctx, taskIds, cause)` evaluates run intents in the
transaction that cleared a blocker. It is called when:

- a dependency is accepted or cancelled (as before);
- a capability delivery releases its consumer tasks (`CapabilityService.releaseBlocked`, also for
  consolidated requests that follow the delivery) and when the delivery accepts the provider task
  (its other dependents);
- a dependency edge is removed (`WorkService.removeDependency`).

For each task, in id order: lock the task, re-read its effective dependencies, lock its active
intent; then re-check expiry, the **authorized task version before anything moves the task**
(a capability release evaluates the intent before it moves `blocked → ready`), the author's
current membership and `run.start`, and run readiness. On success the task moves to ready,
exactly one run is created, and the intent is bound to it (`run_id`, still `active`). A failed check fails the intent with its
code and reason, and the release then proceeds as it would without an intent.

**Dispatch after commit, settled per intent.** The intent stays `active` while its run is in
flight (bound to its run): later evaluations skip it, cancellation answers 404
(it is no longer pending) and a replacement cannot cancel it. After the clearing transaction
commits, `settleAuthorizedStarts` dispatches each run and settles the intent: `consumed` with
its run, or `failed` (`not_ready`) with the dispatch's reason and the run id when the dispatch
fails (the run records `dispatch_failed` and the task is ready again). The clearance — the
acceptance, the delivery, the release, the edge removal — has committed and stands either way.
The `task.run_intent.consumed`/`.failed` audit events carry the cause (`closedTaskId`,
`capabilityRequestId` or `removedDependencyOn`).

## Consequences

- A solo founder sees every review in Needs attention and as a push, and can accept it; inviting
  a second member who may review restores four-eyes review automatically.
- The creator of a task can no longer accept or send back their own task while someone else could
  review it (they could before when no reviewer was named). Owners and admins who want to review
  their own task name themselves reviewer, which stays visible on the task.
- The task page still shows the review actions to everyone with `task.review`; a creator who
  may not review gets the 403 with its reason. Exposing the basis on `TaskDetail` to hide them is
  a follow-up.
- A delivered capability request no longer blocks run readiness of the tasks it released.
- If the API process stops between commit and dispatch, the intent stays `active` with a queued
  run; it is never used twice (the run exists) and expires as usual.

## Tests

- `tests/integration/review-authority.api.test.ts`: a founder's own task is in their queue, can be
  accepted and is pushed to them; with a second eligible member it leaves the creator's queue,
  push and approval center and the creator's accept/rework is 403 while the other member may;
  a named reviewer only; an auditor never; a suspended subscriber gets no push; another tenant 404.
- `tests/integration/run-intent-release.api.test.ts`: capability delivery consumes the intent
  with exactly one run; edge removal consumes it; delivery, edge removal and a manual start racing
  give at most one run; an edited task and a revoked author start none; a dispatch failure leaves
  the release committed and the intent failed with the reason; another tenant 404.
