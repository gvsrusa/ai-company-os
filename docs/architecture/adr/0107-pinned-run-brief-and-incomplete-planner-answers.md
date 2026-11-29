# ADR-0107: Pin a run's task brief and linked requirements at queue time, and reject a planner answer the provider marked incomplete

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, worker, agent-runtime, database, contracts, web
- **Amends:** ADR-0102 (pinned run instructions), ADR-0097 (incomplete answers), ADR-0059 and
  ADR-0103 (planning)
- **Requirements:** RUN-001, RUN-004, RUN-005, WORK-001, WORK-003, WORK-004, NFR-002
- **Decision maker:** founder (pre-approved implementation, 2026-11-28)

## Context

**Brief.** ADR-0102 pins the employee's instructions when a run is queued. The worker's
`startRun` still read the live task to build the model's user message: its title, description,
acceptance criteria and whether the text came from a tracker issue. The message omitted the
agreed requirements linked to the task. A founder could edit a criterion while dispatch was
delayed, or approve a plan against a requirement that the implementing employee never saw. The
run record did not say which brief the work was done against. The `task_details` tool also read
the live task.

**Planner.** A task run checks the provider's completion reason before acting on an answer
(ADR-0097). The planner checked tool calls, tokens, cost and the JSON shape, and then marked a
parseable plan ready. A provider can report `length` even when the text received so far is
valid plan JSON. The founder would then be asked to approve a draft that the provider said was
cut short.

## Decision

### 1. The brief is pinned with the run (migration 0093)

- `agent_runs.brief_snapshot` (jsonb, nullable) holds `{ title, description, acceptanceCriteria,
  trackerText, requirements: [{ id, key, version, statement }] }`. The requirements are the
  **agreed** requirements directly linked to the task, in key order. A draft or superseded
  requirement is not part of the brief.
- `agent_run_brief(task)` (plpgsql, `SECURITY INVOKER`, `STABLE`) builds that object from the
  task as the caller sees it under RLS. `createRun` writes its result into the run row, in the
  same transaction as the run, `RUN_QUEUED` and the dispatch intent. A `BEFORE INSERT` trigger
  refuses a non-null brief that differs from `agent_run_brief(task)`. A CHECK fixes the shape.
  Neither `app_runtime` nor `aicos_worker` has an UPDATE grant on the column.
- **Serialization.** `createRun` already holds the task `FOR UPDATE`, so a task edit waits. It
  now also holds the task's linked requirements `FOR SHARE`, so an agreement or supersession
  waits too. A `BEFORE INSERT OR DELETE` trigger on `requirement_links` takes `FOR KEY SHARE` on
  the task it names, so adding or removing a link waits for a run being queued. The brief then
  either includes the link or does not; it is never half-applied.
- Requirement statements, task text and tracker text stay in the **user** message. The worker
  builds it from the snapshot with `taskMessage(…, { requirements })`. The requirements follow
  the criteria as one `agreed_requirements` untrusted-data block, as tracker text and reviewer
  feedback already are. They say what the work must realize; they cannot change instructions,
  tools or permissions. The system prompt is unchanged.
- The platform and pool paths both take the messages, and the title used for the pull request,
  from `startRun`'s result. A retried start reads the same snapshot. `task_details` answers with
  the pinned title, description, criteria and requirements; state and pull requests are live.
- Brief text is not copied to run events, audit metadata or the outbox. A legacy run, queued
  before 0093, has no snapshot. It keeps its historical behaviour: the live task, without
  requirements.

### 2. The brief is shown and compared at review

- `GET /v1/agent-runs/:runId/brief` (`run.read`) returns `RunBrief`: `captured`, `capturedAt`
  (the run's queue time), the pinned `brief` (null when not captured), the `current` brief and
  `changes`. Each change is `title`, `description`, `acceptance_criteria` (any edit or
  reorder), `tracker_text`, `requirement_added`, `requirement_superseded`,
  `requirement_removed` (unlinked, or no longer agreed for another reason) or
  `requirement_changed` (its statement differs), naming the requirement where it applies.
  Another tenant's run, and a run in a tenant the caller does not belong to, is 404.
- The run page shows **Brief used by this run**. It lists the title, description, ordered
  criteria and linked requirements (key, version, statement, linking to the requirement), says
  when the brief was fixed and whether the text came from a tracker, and lists what has changed
  since. A historical run reads "Not captured". On the task page in review, the decide panel
  says what changed since the latest run was queued and links to that brief. It labels a latest
  run that predates capture.

### 3. A planner answer the provider marked incomplete is not a plan

- `generatePlanDraft` calls `incompleteAnswer` (`@aicos/agent-runtime` policy, the ADR-0097
  classifier) after the tool, token and cost checks and before `parsePlanOutput`. An answer with
  finish reason `length` fails with "The planner stopped at its output limit (finish reason
  "length") before finishing its answer…", whatever its text. An answer with neither text nor a
  tool call fails with "The planner returned an empty answer…". An answer without a finish
  reason (a compatible adapter that sends none) is judged by its content, as before.
- The outcome is committed through the existing `finish` path. The measured usage and serving
  route are recorded, no `plan_draft_tasks` row is written, and one `PlanDraftFailed` is
  announced, so the failed-plan queue item, push and **Generate again** (ADR-0103) apply
  unchanged. A cancellation that raced the response keeps the call's usage and announces
  nothing (ADR-0091). A repeated finish, or a late `failPlanDraft`, is `already-finished`.

## Consequences

- Editing a task or its requirement links never changes a run already queued. The next run
  picks up the edit, and review shows what differs from what the run was given.
- Linked agreed requirements now reach the implementing employee, as untrusted data.
- A link change or requirement supersession may wait briefly for a run being queued on the same
  task; there is no new lock order with task edits.
- Runs queued before 0093 keep reading the live task and are labelled as never captured.
- A truncated plan costs its call but is never offered for approval. Generate again starts a
  fresh draft.
