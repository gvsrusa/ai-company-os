# ADR-0103: Plans generated against agreed requirements; failed plans in the queue and "Generate again"

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, database, worker, contracts, web
- **Amends:** ADR-0059 (task plan drafts), ADR-0062 (stranded drafts), ADR-0086 (plan dispatch),
  ADR-0095 (plans in the queue), ADR-0101 (plan push)
- **Requirements:** WORK-001, WORK-002, WORK-004, NFR-002
- **Decision maker:** founder (pre-approved implementation, 2026-11-28)

## Context

1. **Requirements.** The planner received the project name and the objective. A founder who had
   already written agreed requirements had to repeat them in the objective, then link every
   created task by hand.
2. **Failed plans.** A delegated plan that succeeded reached My Work and could push; a failed
   generation recorded its reason, but the queue selected only `ready` drafts, so a founder who
   closed the browser could wait indefinitely for a plan that had already failed. The objective
   page offered "Draft again" through a fresh create, with no link to the failed draft and no
   protection against a double submission.

## Decision

### 1. Requirements as planner input (migration 0090)

- `POST /v1/objectives/{o}/plan-drafts` accepts `requirementIds` (≤ 50, unique). In the create
  transaction each is read `FOR SHARE` and must be a requirement of the draft's project (else
  404 `not_found`, the same answer for another project's `REQ-n`, another tenant's id or none)
  and `agreed` (else 409 `plan_requirement_unavailable`).
- `plan_draft_requirements` snapshots each (id, version, key, statement, position) with the draft.
  ENABLE+FORCE RLS (runtime: current tenant and active member; insert also needs a planning
  role), composite FKs to the draft and the requirement, immutable, and an insert trigger that
  accepts only an agreed requirement of the draft's own project exactly as it is, while the
  draft is still `draft`. The planning run reads only its own draft's rows (worker policy).
- **Prompt.** The selected keys and statements are added to the user message as JSON data
  beside the objective; the system message describes the `requirements` field, says to use only
  keys from the data and repeats that the text is untrusted data. Statements never enter the
  instructions.
- **Output.** `PlanModelOutput` tasks gain `requirements: REQ-n[]` (default `[]`).
  `parsePlanOutput(text, keys)` refuses a key that was not given ("Task x names requirement
  REQ-9, which was not given for this plan."), so an invented key fails the draft like any other
  malformed answer; repeats collapse. The worker stores the mapping as
  `plan_draft_tasks.requirement_ids`; a trigger accepts only ids of the draft's snapshot, each
  once. Rows from before 0090 map to nothing.
- **Review.** `PlanDraft` gains `requirements` (snapshot plus `currentStatus`/`currentVersion`)
  and each task `requirementIds`. `PATCH` accepts `requirementIds` per task: an id outside the
  snapshot is 400; newly mapping a requirement that is no longer agreed is 409
  `plan_requirement_unavailable` (an existing mapping may stay until corrected).
- **Apply.** After the existing checks, the union of the included tasks' requirements is read
  `FOR SHARE` and each must still be an agreed requirement of the project; otherwise 409
  `plan_requirement_unavailable` naming the task and key, before anything is written. Then tasks,
  dependencies and one `requirement_links` row per (task, mapped requirement) are created in the
  same transaction, each link audited (`requirement.link_added`, metadata `source: plan_draft`,
  `draftId`). A deselected task's mapping creates nothing. Re-applying returns the applied draft.
  **Races:** a supersession that commits first is seen by the `FOR SHARE` read (READ COMMITTED
  re-reads the locked row) and refuses the whole apply; one that comes after waits for the apply
  and then closes the requirement's trace as usual. A plan link records traceability only:
  reviewer-cited coverage still comes from the acceptance receipt (ADR-0099).

### 2. Failed plans in the queue, push and "Generate again" (migration 0090)

- **One identity.** Every path that fails a generation announces `PlanDraftFailed` (aggregate
  `plan_draft`) in the failing transaction: the worker (malformed output, credentials, limits,
  unreachable routes; new worker outbox policy `outbox_events_worker_plan_failed`, only for its
  own run's draft once it is `failed`), a refused dispatch and the stranded-draft reconciler (both
  already recorded it). The episode is `plan_failed:<draft>:<planning run>`. Cancellation never
  makes a draft `failed`, and an inconclusive workflow check changes nothing, so neither
  announces anything.
- **Queue.** `WorkQueueKind` gains `plan_failed` (`plansFailed`, read on every call): a `failed`
  draft, routed like a ready plan (its creator while an active member with `task.write`, else
  owners and admins), with the recorded reason (≤ 400 chars) in `detail`, `link` to
  `/o/<objective>?draft=<id>#plan-h` and `dismissVersion`. It leaves the queue when it was
  generated again, when a newer draft for the same objective and project exists (the founder
  already drafted again), or when the recipient dismisses it at its version (the dismissal
  trigger now admits `ready` and `failed`).
- **Push.** `PushKind` gains `plan_failed`, its own opt-in ("Plans that failed to generate"); no
  existing subscription gains it; a subscription may hold up to 9 kinds. The relay plans one
  delivery per opted-in subscription per episode (`ON CONFLICT`), only while the draft is failed
  and not replaced. The sender sends only while the draft is still failed from that run and the
  item is in the subscriber's own queue (routing, dismissal, replacement). The lock-screen text is
  generic ("A task plan could not be generated in <company>."); the reason stays on the
  authenticated page.
- **Generate again.** `POST /v1/plan-drafts/{d}/retry` (If-Match, Idempotency-Key, body `{}`),
  for the creator or an owner/admin (403 otherwise), on a `failed` draft (409 otherwise, 412 when
  stale). Under the failed draft's row lock it creates a new draft through the ordinary create
  (same objective, project, planner and requirement selection), so the current eligibility,
  execution policy and budget checks apply, with `retry_of = <failed draft>`, then dispatches it
  after commit. A draft already generated again answers 200 with that replacement (double
  clicks, replays with new keys, a stale version): `UNIQUE (tenant_id, retry_of)` backs it, and an
  insert trigger accepts `retry_of` only for a failed draft of the same objective and project.
  `PlanDraft` gains `retryOf` and `replacedBy`. Audit `plan_draft.retried`.
- **Web.** My Work shows "Plan failed" items with "Generate again" and "Dismiss"; the objective
  page replaces "Draft again" with "Generate again" and links a failed draft to its replacement
  and back. The plan form offers the agreed requirements of the linked projects; the review
  table shows each task's requirement keys (folded into the muted line on phones), the edit sheet
  corrects them, and a requirement superseded since drafting is called out before applying.

## Consequences

- A founder plans directly against agreed requirements and gets trace links for exactly the
  tasks they approve, never for a requirement that stopped being agreed.
- A failed plan is never silent: it waits in the right person's queue, can push once, and can be
  generated again once, under the same checks as a new plan.
- Failures recorded before migration 0090 also appear (they are `failed` drafts) unless a newer
  draft for the same objective and project exists. Drafts are not deleted, so a founder dismisses
  any they no longer care about.
- Tests: `integration/plan-requirements.api.test.ts`, `integration/plan-failed.api.test.ts`,
  `packages/contracts/src/planning.test.ts`, `apps/worker/src/planning-messages.test.ts`.
