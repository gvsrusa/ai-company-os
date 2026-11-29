# ADR-0109: A push for the incoming reviewer, and bounded retries after a push service's explicit "try later"

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, database, worker
- **Amends:** ADR-0058 (browser push), ADR-0094 (reviewer eligibility), ADR-0104 (suspension
  takeover push)
- **Requirements:** WORK-002, ORG-001, NFR-002
- **Decision maker:** founder (pre-approved implementation, 2026-11-28)

## Context

1. **A review can change hands silently.** Changing a task's reviewer emits only
   `TaskUpdated`. The push planner (ADR-0058) listens for task transitions and run finishes. A
   teammate named reviewer after the task entered review (a two-person handoff, or an owner
   replacing a suspended reviewer, ADR-0094) gets the item in My Work without an alert. The
   ordinary review push of that entry was already processed, and for them it was skipped,
   because they were not the reviewer then.
2. **One temporary rejection loses an alert.** A push service answering `429` or `503` ended
   the delivery as `failed`. A solo founder who relies on push can miss a review or a failed
   plan because of one rate limit.

## Decision

### 1. Review handoff push

- **Assignment, recorded by the database.** Migration 0095 adds
  `tasks.reviewer_assigned_version` and `reviewer_assigned_at`, kept by a trigger. They are set
  only when `reviewer_user_id` changes: to the new row version (`OLD.version + 1`) and the
  transaction time. They are NULL when there is no reviewer. Any other update keeps them, so a
  title edit or saving the same reviewer again is not a new assignment. Whatever a writer
  sets is replaced. Existing rows keep NULL, because when their reviewer was named was never
  recorded.
- **Event.** `PATCH /v1/tasks/:taskId` (`RuntimeService.updateTask`) records
  `TaskReviewerChanged` in the same transaction, and only when the reviewer id changed
  (`apps/api/src/notifications/review-handoff.ts`; a one-line hook in the update). The payload
  holds ids and the new version only. A refused change (403 wrong role, 412 stale version, 404
  for another tenant) records nothing.
- **Episode.** `review_handoff:task:<task>:<review-entry transition>:a<assigned version>`
  (`packages/database/src/review-handoff.ts`, shared by the planner and the sender). A handoff
  exists only while the task is `in_review`, its latest `→ in_review` transition is older than
  the assignment (compared in SQL), and a reviewer is named. A reviewer named before the review
  began is covered by the ordinary review push of that entry.
- **Planning.** On `TaskReviewerChanged` the planner builds a `task_review` delivery for the
  current handoff. It does this only for the incoming reviewer's own subscriptions that opted
  in to `task_review`, in the event's tenant. A replayed event names the same episode and
  plans nothing new.
- **Send time.** The sender re-checks everything on each attempt:
  - the subscriber is an active member;
  - the item is in their own work queue (named reviewer, eligible);
  - the handoff is still the task's current one: the same review entry, the same assignment
    version, and the subscriber is that reviewer;
  - the kind is still opted in.

  A reassignment B → C, B → C → B, an acceptance, a new review entry or a suspension before
  delivery skips the stale alert. If the subscription was already sent the ordinary review
  push of the same entry (they were an eligible reviewer before being named), the alert is
  skipped as `already alerted for this review`.

- **Message.** The ordinary review text ("A task needs your review in <company>.") and the
  review link of the queue item. The lock screen never shows the title.

### 2. Retries after an explicit transient rejection

- Only `429` and `503` are retried. A timeout, a dropped connection, a refused address and any
  other status stay terminal. They may have been delivered, and a retry must not create a
  second alert. `404`/`410` still remove the subscription and its deliveries.
- The same claimed row is rescheduled: it stays `pending` with its subscription, episode and
  `created_at` (the 60-minute freshness window of ADR-0058), and its claim is released.
  Migration 0095 adds `push_deliveries.attempts` (HTTP attempts made) and `not_before`.
  `auth.claim_push_deliveries` skips rows that are not yet due. Two senders still claim a due
  row once (`FOR UPDATE SKIP LOCKED` and a lease).
- The delay is the push service's `Retry-After` (delay-seconds or HTTP-date), otherwise an
  exponential backoff of 30 s, 1, 2, 4 min, capped at 15 min, and never less than 1 s apart.
- The retries stop as `failed` at 5 attempts (`HTTP 503 after 5 attempts`), or when the next
  attempt would land after the freshness window (`HTTP 503; no retry before it expires`).
- Every retry is a full send-time evaluation. A kind turned off, a decided or resolved item, a
  suspended recipient or a superseded episode during backoff skips the delivery with no
  further HTTP request.

## Consequences

- A handoff costs one extra outbox event per real reviewer change. Webhook subscribers may
  subscribe to `TaskReviewerChanged`. Its payload holds ids only.
- Assignments made before migration 0095 never produce a handoff alert.
- A sender pass reports `retried` beside `sent`, `skipped`, `failed` and `gone`.
- Not done: retrying ambiguous outcomes (timeouts), and push for reviewer changes outside
  review (the review entry push covers them).

## Evidence

- `tests/integration/reviewer-handoff-push.api.test.ts`: A → B alerts B once; a replay, a
  title-only edit and saving B again alert nobody; a refused change records nothing (403, 412,
  other tenant 404); naming before the review began gives only the ordinary alert; someone
  already alerted is not alerted again; B → C, B → C → B, acceptance, suspension and kind
  turned off before delivery skip B; reassignment away from a suspended reviewer alerts the
  incoming one; the other tenant's subscription gets nothing.
- `tests/integration/push-retry.api.test.ts`: covers a 429 then a 201 on the same row, with
  `Retry-After` honored and one accepted delivery. Two senders race for the due retry and make
  one request. A kind turned off, the review decided or the recipient suspended during backoff
  sends no second request. A 410 after a retry removes the subscription. Persistent 503s stop
  at the cap and at expiry. A 500 and a dropped connection are not retried.
- `apps/api/src/notifications/push-retry.test.ts`: the `Retry-After` parsing, the backoff
  schedule, the cap and the freshness window, and handoff episode parsing.
