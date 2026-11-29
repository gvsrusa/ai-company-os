# ADR-0113: Show the selected run's brief in review decisions, and stop on a provider content-filter outcome

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** web, worker, agent-runtime
- **Amends:** ADR-0107 (pinned run brief), ADR-0097 (incomplete model answers), ADR-0056 and
  ADR-0073 (review decisions)
- **Requirements:** RUN-001, RUN-004, RUN-005, WORK-003, NFR-002
- **Decision maker:** founder (pre-approved implementation, 2026-11-29)

## Context

**Review.** Accept work and Request rework both let the reviewer name an older run. The task
page's ADR-0107 drift note describes only the latest run. If a criterion changed between two
attempts and the reviewer selected the older one, the page could still say that nothing changed.
That reassurance was true only for the newer run.

**Content filter.** Adapters keep the provider's `finish_reason` (ADR-0097). The shared check
fails `length` and empty answers. An answer marked `content_filter` with surviving text, a
syntactically valid tool call or parseable plan JSON passed that check. A coding run could then
publish a pull request. A planner could offer a plan for approval.

## Decision

### 1. "Brief used by this run" inside each decision form

- Each decision form shows a **Brief used by this run** panel directly under its run select
  (`ReviewRunBrief`, placed with `ActionForm`'s new `afterField`). The panel follows the select.
  It shows the selected run's pinned criteria and requirements. It also shows what changed
  since that run was queued, and links to `/run/<id>#brief-h`. Below that, the task's current
  criteria stay visible. In Accept work they are labelled as the criteria being accepted, at the
  task version. In Request rework they are labelled as the criteria the next run will get.
- Data comes from the existing `GET /v1/agent-runs/:runId/brief` (no API change) through the
  server action `loadReviewRunBriefAction(tenant, task, run)`. It validates the ids. It answers
  `unavailable` for any failed read, and for a run whose `taskId` (or `runId`) is not the
  requested one, such as a forged or stale option. A forged run is never shown as this task's
  brief.
- Results are stored **by run id**, and the panel always shows the entry for the run selected
  now. A slow answer for an earlier selection lands under its own id. It can never replace what
  is on screen. The default (latest) run's comparison is read with the page, so the dialog opens
  without loading.
- The panel has separate states for each case. With no specific run selected, nothing is
  compared. For a run queued before ADR-0107, it says the brief was not captured. When the
  comparison cannot be read, it says so and offers **Try again**. Loading has its own state.
  Captured runs show either a change warning or "has not changed since this run was queued".
- Submission is unchanged. The decision still carries `If-Match` with the task version, and the
  API still refuses a run of another task on `reviewedRunId` (404).

### 2. An explicit `content_filter` outcome fails the run or plan

- `filteredAnswer(res)` (`@aicos/agent-runtime` policy, deterministic) returns
  `{ kind: 'filtered', finishReason: 'content_filter', reason }` only for that explicit
  reason. `stop`, `tool_calls`, `length` and an omitted reason pass through it unchanged. The
  reason starts `content_filtered:` and says whether tool calls were dropped.
- **Task runs** (platform and pool alike, one workflow): the check runs after the existing
  deadline and token-limit checks, so their precedence is unchanged. It runs before the ADR-0097
  check, so a filtered empty answer is reported as filtered. It also runs before any tool of the
  batch or any publication. A filtered answer finishes the run `failed` through the usual terminal
  path, which writes one `RUN_FAILED` event with `incompleteAnswer: "filtered"` and
  `finishReason`. The step's measured usage and earlier tool results and workspace writes stay as
  recorded. The check is gated by workflow patch `provider-content-filter-v1`, so histories
  recorded before it replay as recorded (fixture
  `tests/fixtures/histories/agent-run-pre-content-filter.json`, recorded with the round-13
  workflow: a filtered answer whose tool still ran).
- **Planning** (an activity, no patch needed): `filteredAnswer(r) ?? incompleteAnswer(r)`
  after the tool, token and cost checks. A filtered answer fails the draft with a reason for the
  founder. It proposes no tasks and announces one `PlanDraftFailed`. Generate again is offered as
  for other failures.
- The web maps `content_filtered:` to "The model provider's content filter stopped the answer
  (finish reason "content_filter"). None of its tool calls ran and nothing was published."
  (`runFailureText`). The planner reason is already written for the founder.

## Consequences

- A reviewer always sees the brief of the run they name, or an explicit statement that it is
  unknown. The page-level note still describes the latest run, and says so.
- Text that survives a provider's filter is never acted on. A provider that maps filtering to
  some other reason is not covered. Only the explicit `content_filter` reason counts.
- No migration, no contract change and no new dependency.

## Verification

- `packages/agent-runtime/src/completion.test.ts`: classifier positives and negatives, and the
  adapter keeping `content_filter` beside a valid tool call.
- `tests/integration/provider-content-filter.api.test.ts` (real PostgreSQL, Keycloak, Temporal,
  pool loop). It covers filtered text after a workspace edit, a filtered valid tool call (zero
  `TOOL_REQUESTED`, no authorizations), a filtered empty answer, and a pool run filtered after a
  pool write (no publish job, no commit). It covers filtered valid plan JSON (no draft tasks,
  one `PlanDraftFailed`). Positive cases are `stop`, `tool_calls`, an omitted reason, a pool
  `stop`, and plan JSON with `stop` or no reason. It also replays the pre-patch fixture and
  every history recorded in the file.
- `tests/e2e/run-brief-selection.spec.ts` (real stack, Ollama). The test queues a legacy run L,
  then A, changes a criterion, and queues B. It switches B → A and checks the warning, then
  holds L's response, switches back to B, and checks that the late answer never replaces B.
  It also covers a legacy run, a failed read with Try again, a forged run of another task (shown
  as unavailable, and refused on submit), and no specific run, in both forms.
