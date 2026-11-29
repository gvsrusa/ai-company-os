# ADR-0102: Pin a run's employee instructions at queue time, and stop at an answer over the token limit

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, worker, agent-runtime, database, contracts, web
- **Amends:** ADR-0065 (run dispatch intent), ADR-0092 (effect fence), ADR-0097 (incomplete answers)
- **Requirements:** RUN-001, RUN-003, RUN-005, NFR-002
- **Decision maker:** founder (pre-approved implementation, 2026-11-28)

## Context

**Instructions.** `createRun` recorded the employee's `agent_version` and `instructions_digest`,
but the worker's `startRun` read the live `agents` row and built the system prompt from its
current name, role title and instructions. If a founder edited the employee while the run was
queued, the run did its work under the new instructions. Its record still named the old version
and digest. A retried start activity had the same gap. Planning already avoided this:
`plan_drafts` copies the planner's name and instructions.

**Token limit.** The task workflow checked `maxTotalTokens` only before each model step. After a
response it added the reported usage and checked the deadline and whether the answer was
complete. It could then run the answer's tool batch, or publish the working copy as a pull
request. An answer that took the run over the limit could therefore cause an external effect
before the next check stopped the run. The planner already checks the limit right after its
response.

## Decision

### 1. The prompt inputs are pinned with the run (migration 0089)

- `agent_runs` gains `agent_name_snapshot`, `role_title_snapshot` and `instructions_snapshot`.
  `createRun` writes them in the same transaction as the run, `RUN_QUEUED` and the dispatch
  intent (ADR-0065). It reads the employee `FOR SHARE`, so a concurrent edit waits and the
  snapshot is exactly the recorded version and digest.
- The database enforces the snapshot:
  - all three columns are set or none are;
  - the instructions hash to `instructions_digest`;
  - a `BEFORE INSERT` trigger requires the snapshot to equal the employee row at
    `agent_version`;
  - neither `app_runtime` nor `aicos_worker` has an UPDATE grant on the columns.
- The worker's `startRun` builds the system prompt from the snapshot (`authorizedPersona`). The
  platform path and the private-pool path take the prompt from `startRun`'s result, so both use
  it. A retried start reads the same snapshot.
- A **legacy** queued run (queued before 0089, so no snapshot) uses the live row only while that
  row is still the recorded version with the recorded digest. Otherwise `startRun` fails
  non-retryably with `InstructionsChanged: instructions_changed: …`, which tells the user to
  start a new run. The run ends `failed` before any model call, tool effect or spend
  reservation.
- Instruction text stays out of run events, audit metadata and the outbox. They carry the digest
  only, as before. The run API exposes only `instructionsPinned: boolean`. The run page states
  that later edits apply to later runs.

### 2. An answer over the token limit starts nothing

- `tokensOverLimit(usage, limits)` (`@aicos/agent-runtime/policy`, deterministic) returns the
  limit and the actual count when cumulative `promptTokens + completionTokens` is **strictly
  greater** than `maxTotalTokens`. The workflow calls it right after a model step's usage is
  added. The usage is the route that served the step, after any fallback, platform or pool. The
  check follows the deadline check and comes before the incomplete-answer check (ADR-0097),
  every tool call and every publication.
- Over the limit, the run ends `budget_exhausted` with
  `token_limit_exceeded: the model's answer brought the run to N tokens, over its limit of L; …`.
  The single `BUDGET_EXHAUSTED` event carries `tokenLimit` and `tokensUsed`. The completed call
  stays settled and its usage stays recorded. Earlier tool results and workspace writes stay as
  evidence. None of the answer's tool calls is requested, and nothing is published. The task
  moves to Failed.
- **Equality.** An answer that brings the run exactly to the limit is acted on: a final answer
  finishes, and a tool batch runs. The next model step is then refused by the existing
  pre-step check (`>=`, "token limit of L reached").
- The check is gated by the workflow patch `post-response-token-limit-v1`, called only when the
  limit is exceeded. A history recorded before it replays exactly as recorded. A recorded
  pre-change history is kept as a replay fixture
  (`tests/fixtures/histories/agent-run-pre-token-limit.json`).

## Consequences

- Editing an employee never changes a run already queued; the next run picks up the edit.
- A run queued before this change and then edited fails once with a clear reason; starting it
  again pins the current instructions.
- One more check per model step; no new tables, endpoints or roles.
- The web run page explains both stop reasons in plain words and marks a budget that a final
  answer overshot ("over the limit").
