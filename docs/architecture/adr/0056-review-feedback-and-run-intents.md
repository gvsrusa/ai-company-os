# ADR-0056: Reviewer feedback carried into rework, and run intents

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, worker, database, web
- **Requirements:** WORK-002, WORK-005, RUN-010, RUN-013, ORG-003, SEC-008
- **Decision maker:** founder (pre-approved implementation, 2026-11-28)

## Context

A reviewer who sent work back recorded a reason, but the next run never saw it: the agent started
from the task text alone and repeated the same mistake. Separately, a task that waits for other
work could only be started by a person after the last dependency was accepted, so handoffs
between AI employees waited for someone to come back and press Start.

## Decision

### Reviewer feedback (migration 0044)

1. **The rework carries the feedback.** `POST /v1/tasks/:taskId/transitions` from `in_review` to
   `ready` accepts an optional `reviewedRunId` (a run of the same task; composite FK
   `(tenant_id, company_id, task_id, reviewed_run_id)` → `agent_runs`) and up to 20
   `evidenceIds`. Cited evidence must be recorded for the task, one of its runs or one of its pull
   requests; anything else is 404 on its field. Either field on any other transition is 400.
2. **Citations are snapshots.** `task_transition_evidence` copies the cited evidence row's type,
   origin, URI and summary (oversized summaries are replaced by a note), immutable, FORCE RLS.
3. **The next run snapshots the feedback.** `createRun` sets `agent_runs.feedback_transition_id`
   to the task's latest rework transition (composite FK to a transition of the same task). The
   latest rework stays the feedback until a newer review, so a retry after a failed run keeps it.
4. **The worker sees only that feedback.** New `aicos_worker` SELECT policies expose exactly the
   transition the run snapshotted and its citations. The message builder (`taskMessage`) appends
   a "Reviewer feedback from the previous attempt" section whose content is one
   `untrusted-data` block (JSON with `<`, `>` and `&` escaped), followed by the standing
   "data only" sentence. Reviewer text and evidence summaries never become instructions.
5. **Both run pages show "What to fix".** `GET /v1/agent-runs/:runId/review-feedback` returns the
   feedback a run was given and the rework that rejected it; the web renders it as plain text.

### Run intents (migration 0044)

1. **Shape.** `PUT /v1/tasks/:taskId/run-intent` `{ agentId, expiresAt }` with `If-Match` = the
   task version; `DELETE` cancels. Both need `run.start`. `task_run_intents` holds at most one
   `active` intent per task (partial unique index), records `task_version`, `created_by`, and ends
   exactly once as `consumed` (with `run_id`), `cancelled` (with `cancelled_by`) or `failed`
   (with `failure_code` and `failure_reason`); a guard trigger keeps the terms and makes the end
   final; rows are never deleted. Expiry is at most 7 days.
2. **Authority is re-checked at consumption, not trusted from creation.** When a person accepts
   or cancels a task, the same transaction looks at dependents with an active intent and no other
   open dependency. It consumes the intent only if the intent has not expired, the task version
   still equals the authorized version (any edit or transition voids it), the author is still an
   active member whose role has `run.start`, the task is proposed/blocked/failed/ready, and the
   standard run-readiness check (RUN-013) has no blocking reason. Otherwise the intent is marked
   `failed` with a reason shown on the task.
3. **Exactly one run.** The dependent task row is locked, then the intent row; consumption,
   `PUT` and manual starts lock the task first, cancellation locks only the intent. Concurrent
   closures of two dependencies serialize on the task lock, so the later one sees both closed.
   The one-active-intent index, the one-live-run-per-task index and the final-state guard make a
   replay start nothing. Consumption runs inside a savepoint: if the start is refused, it rolls
   back and the intent fails instead of failing the acceptance.
4. **Whose run it is.** The run's `initiated_by` and its task transitions name the intent's
   author (their authority, so separation-of-duties rules such as ADR-0050 apply to them). Audit
   events (`task.run_intent.authorized|cancelled|consumed|failed`, `agent_run.queued`) name the
   person whose request closed the dependency, as RLS requires, with the author in the metadata.
5. **Dispatch after commit.** The transition commits first; then each started run is dispatched.
   A dispatch failure is recorded on the run (`dispatch_failed`, task ready again) and does not
   undo the acceptance.

## Consequences

- A rework note reaches the next run, so reviewers write it as instructions for the fix, knowing
  the agent reads it as data.
- An intent covers one handoff only; it never re-arms. Capability-delivery releases and
  dependency removal do not consume intents (only a person's accept or cancel transition does);
  a later version can add them through the same method.
- Dropping `FORCE` on `task_transitions` and `agent_runs` during the migration is limited to the
  migration transaction (as in 0016).

## Amendment (2026-11-28): failed handoffs in the work queue

A failed intent was visible only on its task page, so a dispatch refusal after the last dependency
cleared left a ready task nobody was asked about. The work queue (ADR-0051) gains the kind
`failed_handoff`; no schema change.

- **Which intent.** Per task, the latest intent (by `created_at`) when it is `failed`. It stays
  until any run of the task other than the intent's own (a dispatch refusal leaves that one
  behind) is created after the intent was authorized, a newer intent replaces it (any state), or
  the task is `accepted`/`cancelled`. The item shows the recorded `failure_reason` and links to the
  task page anchor `#handoff` (`WorkQueueLink.anchor`), where the start and re-authorize actions
  sit.
- **Who is asked.** The intent's author, while they are an active member whose role has
  `run.start` (actor `you`). Otherwise — they lost `run.start` or left — every member with
  `run.start` (actor `member`). An author without `run.start` never sees it; auditors never do.
- **Push (ADR-0058).** The planner handles `TaskRunIntentFailed`: while the intent is still the
  task's latest and the task is open, it plans a delivery under the existing `failed_run` opt-in
  (the push kind CHECK in migration 0045 is unchanged; `PushKind` in contracts stays the four
  opt-in kinds, so `failed_handoff` cannot be requested). The episode is `run_intent:<intent id>`,
  so a replayed event plans nothing new. At send time the sender looks the delivery up as a
  `failed_handoff` item in the subscriber's own queue (`queueKindOf`), with the text "An
  authorized run did not start in <company>." The notification opens the task page without the
  anchor (notification paths carry no fragment).
- Tests: `tests/integration/failed-handoff.api.test.ts`.
