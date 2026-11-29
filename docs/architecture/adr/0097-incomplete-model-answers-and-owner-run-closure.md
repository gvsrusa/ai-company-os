# ADR-0097: Stop incomplete model answers, and let an owner close a fenced run with an unknown outcome

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** agent-runtime, worker, api, database, contracts, web
- **Amends:** ADR-0092 (cancellation fence), ADR-0093 (run outcome recovery), ADR-0046 (pool jobs)
- **Requirements:** RUN-004, RUN-005, WORK-005, OPS-002, NFR-002
- **Decision maker:** founder (pre-approved implementation, 2026-11-28)

## Context

**Incomplete answers.** The worker treated any model answer without tool calls as the final
answer. It substituted "(the agent returned no text)" for empty content, published the working
copy and sent the task to review. The OpenAI-compatible and Ollama adapters dropped the
provider's completion reason. An answer cut off at the output limit, whether it was text or a
partial tool call, or a reply that only reasoned (adapters strip `<think>` blocks), could
therefore become a review request for work the model never finished.

**Unknown outcomes.** ADR-0093 recovers a run when Temporal reports that its workflow ended.
If Temporal has no history of the workflow (retention expired) or stays unreachable, the run is
marked `unknown` and left open. It stays open forever, and the one-live-run-per-task rule
blocks a retry.

## Decision

### 1. The completion reason is kept and checked

- `ModelResponse.finishReason` stores the provider's reason, normalised by
  `completionReason` to `^[a-z][a-z0-9_]{0,39}$`. The reason is OpenAI-compatible
  `choices[0].finish_reason` or Ollama `done_reason`. Any other value is not recorded.
- The reason is carried through the stored step result: `MODEL_COMPLETED.finishReason`, the
  activity's `StepResult`, and the private-pool result (`PoolModelOutcome.response.finishReason`).
  The pool result is re-validated on the platform like every other field.
- `incompleteAnswer(res)` (`@aicos/agent-runtime/policy`, deterministic) returns:
  - `truncated` when the finish reason is `length`, with or without tool calls;
  - `empty` when the answer has no tool call and no text after reasoning is stripped.
  - A tool-only answer is complete. So is a text answer that changed no files: it still
    completes as `completed_unverified` with "No files were changed".
- The workflow checks this right after the step's usage is counted and the deadline is
  checked. That is before the first tool call of the batch and before any publication. An
  incomplete answer ends the run `failed` with an `incomplete_model_answer: …` reason. The one
  `RUN_FAILED` event carries `incompleteAnswer` and `finishReason`. The step's measured usage is
  already recorded. Earlier tool results and workspace writes stay as recorded evidence.
  Nothing is published, no tool of that answer runs, and the task moves to Failed, not In
  review.
- The check is gated by the workflow patch `incomplete-model-answer-v1`. A history recorded
  before it replays exactly as recorded.

### 2. An owner closes a fenced run with an unknown outcome

- **Preconditions.** The caller must be an owner (`run.abandon`, `OWNER_ACTIONS`). The run must
  be live, and its cancellation (ADR-0092) must already be committed: `cancel_requested_at` is
  set, so the fence refuses every new model call, pool job, tool effect and publication. Its
  outcome check must be `unknown` (`NOT_FOUND` or `UNREACHABLE`).
- **Review.** `GET /v1/agent-runs/:runId/abandonment` (`run.read`) shows:
  - the last observation and its `revision`;
  - the cancellation and its delivery;
  - the recorded effects (ledger-authorized model calls, fence-authorized tool effects and
    publications, events);
  - the unsettled calls (holds still held or ambiguous with a positive amount);
  - the blockers (`run_ended`, `not_fenced`, `outcome_not_unknown`, `not_owner`).
- **Confirmation.** `POST /v1/agent-runs/:runId/abandon {runId, checkRevision, reason}` is
  bound to the run and to the revision the owner reviewed.
  `run_outcome_checks.revision` (migration 0084) changes with every change of the observation
  (state, status, detail, check count, times). A claim alone does not change it.
- **One transaction, under `run_effect_lock` and the run's row lock.** These are the same locks
  the cancellation, every effect authorization and the worker's `finishRun` take. The
  transaction:
  1. rechecks that the run is live, fenced, still `unknown` and at the confirmed revision;
  2. ends the run `failed` through `endRunOnce`, the conditional terminal write shared with the
     worker and the reconciler;
  3. inserts `run_abandonments`, the **local decision**: the owner, the reason, the observation
     and revision, the cancellation time, and the calls left unsettled with their amount. The
     row is immutable. RLS lets only an owner insert it, as themself, for a run that has ended
     in this transaction, whose cancellation time matches, and whose check is still `unknown`
     at that revision;
  4. moves the check `unknown → abandoned`. This is conditional on the revision, so a check
     written meanwhile refuses the whole closure with 412. `abandoned` is final, like
     `recovered`. `workflow_status` keeps the **remote** observation, still unknown;
  5. turns every hold still `held` into `ambiguous`, counted in full, with
     `auth.model_spend_close_abandoned_run`. That function now also accepts the owner who
     recorded the decision for that run. The transaction then cancels an open pool job;
  6. writes the one terminal `RUN_FAILED` (`abandoned: true`, `decidedBy`, `workflowStatus`,
     usage, unsettled calls and micros);
  7. moves the task `running → failed` (a human transition) through the reconciler's guard
     `moveTaskIfCurrentRun`. The task moves only while this run is still the task's latest and
     the task still runs it;
  8. records the audit event `agent_run.abandoned` and the `AgentRunFinished` outbox event.
- **Races.** The worker's finalization, the reconciler's recovery and the closure all end the
  run through `endRunOnce` on a locked row, so exactly one of them wins. A loser that finds the
  run ended answers 409 (closure) or writes nothing (worker, reconciler). The reconciler never
  overwrites a final (`recovered`/`abandoned`) check. A new observation between review and
  confirmation answers 412.
- **What it says.** The failure reason, the inspector and the event say that the decision is
  local. Whether work sent before the cancellation finished is unknown, nothing was undone, and
  unsettled calls stay held in full until reconciled (ADR-0083). The closure never starts,
  retries or replaces a workflow. Retrying the task (Failed → Ready, start) creates a distinct
  run with a new id. Late evidence of work authorized before the fence is still accepted after
  the closure: events, and provider reconciliation of the ambiguous holds. A late `finishRun`
  writes nothing.
- **Errors.** `run_cancellation_required` (409) and `run_outcome_not_unknown` (409) are new
  stable codes. A stale run or revision answers `precondition_failed` (412). An ended run
  answers `conflict` (409).

## Consequences

- A truncated or empty answer can no longer reach review or open a pull request. The run fails
  visibly, with its measured cost and earlier evidence kept.
- An owner can free a task stuck behind an unknown outcome without pretending the remote work
  was undone or free. The decision, its actor and its reason are separate from the observation.
- Open: a provider that cuts off output without reporting `length` is only caught when nothing
  usable came back.
