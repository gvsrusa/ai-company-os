# ADR-0153: Answer a plan handoff's question and return it, and open the current action from notification history

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api (planning, notifications), contracts, database, web
- **Amends:** ADR-0139 (plan review handoff), ADR-0148 (handoff notes), ADR-0150 (recent push
  deliveries), ADR-0112 (one-record queue lookup)
- **Requirements:** LIF-003, WORK-002, ORG-001, NFR-003

## Context

1. **A handoff question had no durable answer.** ADR-0148 lets a reviewer hand a ready plan to a
   teammate with a "What needs review?" note. The teammate could edit the plan or hand it back,
   but the question and its answer were not kept together: the next handoff replaced the note the
   view showed, and nothing recorded who answered, at which draft version, or to whom the plan
   went back.
2. **Notification history ended at the explanation.** "Recent deliveries" (ADR-0150) says when a
   push was attempted and why it succeeded or failed, but a founder who missed it still had to
   find the work. Linking every row up front would cost a queue lookup per row, and a stored link
   would point an old alert at a later episode of the same record (a new handoff, a new rework).

## Decision

### 1. "Answer and return"

- Migration 0136 adds `plan_review_answers` (ENABLE+FORCE RLS: member read; insert as oneself
  with a planning role; immutable; composite FKs to the draft, to the question assignment
  `(tenant_id, draft_id, question_revision)`, to the return assignment
  `(tenant_id, draft_id, return_revision)` and to the answerer's membership; the FKs are created
  with the referenced tables at NO FORCE inside the migration, as in 0105). One row per question
  (`UNIQUE (tenant_id, draft_id, question_revision)`), `return_revision = question_revision + 1`,
  answer 1–2000 characters of plain text, the draft version reviewed. A trigger accepts it only
  while the draft is ready at exactly that version, the question assignment has a note and names
  the answerer, and the return assignment is the draft's latest, at the same version, made by and
  from the answerer.
- `POST /v1/plan-drafts/:draftId/review-answers` (If-Match: the draft version reviewed,
  `task.write`, `PlanReviewAnswer { assignmentId, expectedRevision, answer, assigneeId? }`). Under
  the draft row lock (so it serializes with apply, edit and another handoff): an answered question
  is 409 `conflict` (repeated submission); a draft that is not ready is 409; a stale version, a
  different current assignment or revision is 412; anyone but the current eligible assignee
  (owners and admins included) is 403; a handoff without a note is 409. The plan returns to the
  reviewer it was handed from (else, when it was with owners and admins, the person who asked).
  When that person can no longer apply plans, `assigneeId` must name an eligible teammate other
  than the caller (`plan_reviewer_ineligible` otherwise; the handoff candidates are offered). The
  return assignment and the answer are inserted in the same transaction: if either fails, neither
  stands. Audited as `plan_draft.review_answered` (ids, revisions, version, from, to; no text);
  it announces `PlanReviewHandedOff` for the return assignment, so the recipient's plan-ready push
  follows ADR-0139 unchanged. The answer text is never in the event payload, audit metadata,
  notifications or planner input.
- `PlanReview` gains `answerReturn` (set only for the caller who may answer now: `returnTo` and
  whether they are still eligible) and `exchanges`: every handoff question of the draft, newest
  first (up to 50), with who asked whom at which version and, once given, the answer, its author,
  the version reviewed and who received the plan. Rows are immutable, so the exchange survives
  later handoffs and edits. Web: **Answer and return** beside the note (a recipient select only
  when the reviewer is ineligible) and a **Review questions** list on the plan, also shown after
  the plan is applied or cancelled; all text rendered as text.

### 2. "Open current action" on a recorded delivery

- `PushLastDelivery` gains the delivery `id`.
- `GET /v1/me/push-subscriptions/:subscriptionId/deliveries/:deliveryId/action` (`tenant.read`,
  `PushDeliveryAction { deliveryId, kind, state: open|ended, path }`). Resolved for that one
  delivery on demand: the delivery is read under the caller's RLS for their own subscription
  (a revoked browser, whose deliveries cascade away, another member's delivery and another
  tenant's id are the same 404). `PushSender.currentAction` then applies the sender's own checks:
  active membership, the one-record queue predicate (`WorkQueueService.item`, ADR-0112) for the
  delivery's queue kind, the recorded episode still current (`episodeCurrent`: a later handoff,
  rework, verification or task episode of the same record ends it), and for a takeover alert the
  suspension it names still open. `path` is the queue's own destination (`itemPath` /
  `queueLinkPath`, the same link as My Work). Nothing is sent, planned or updated; the stored
  transport outcome stays as recorded.
- Web: each row of Recent deliveries has **Open current action**; it navigates when the action is
  open (only to a path in the same organization) and otherwise says the action has ended, next to
  the unchanged delivery explanation.

## Consequences

- A question, its answer and the return are one recorded decision a founder can revisit.
- History rows cost no queue lookup; only a requested row is resolved.
- No new error codes. Tests: `tests/integration/plan-review-answer.api.test.ts`.
