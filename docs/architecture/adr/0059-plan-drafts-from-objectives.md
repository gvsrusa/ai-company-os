# ADR-0059: Task plan drafts from an objective

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, worker, database, contracts, web
- **Requirements:** ORG-003 (objectives), WORK-002 (task provenance), RUN-003/RUN-008 (metered,
  policy-bound model use), NFR-002 (tenant isolation)

## Context

An objective says what the company wants; turning it into executable tasks was all manual. A
planner AI employee can propose a breakdown, but the proposal is model output: untrusted, possibly
malformed, possibly cyclic, and it must never create work by itself. Agent runs (`agent_runs`)
are bound to one task (`task_id NOT NULL`, the task moves to `running`, the worker's RLS is
derived from that task), so a run that exists _before_ any task cannot reuse that table without
changing the run model that every runtime path, contract and policy relies on.

## Decision

1. **Records (migration 0046).** `plan_drafts` snapshots what a plan is drafted from: the
   objective at a version (title, description), the linked project, the planner (agent id,
   version, name, instructions), the model routes and the budget taken from the company
   execution policy. `plan_draft_tasks` holds the proposed tasks (key, position, title,
   description, acceptance criteria, dependency keys, selected, created task id). Both have
   ENABLE + FORCE RLS on `auth.current_tenant_id()` and `auth.is_active_member()`, composite
   `(tenant_id, company_id, …)` foreign keys, no deletes, and guard triggers: scope and snapshot
   columns never change, every draft update is a new version, tasks are inserted only while the
   draft is generating and edited only while it is ready, and a created task id is written once.
2. **Status.** `draft` (recorded) → `generating` (handed to the worker) → `ready` | `failed`;
   `ready` → `applied`. `failed` and `applied` are final. The database refuses other moves and
   lets the worker role only finish its own generation. A draft that stays `draft` was never
   handed off and says so in the UI.
3. **The planning run is its own metered run.** `POST /v1/objectives/:id/plan-drafts`
   `{projectId, agentId}` (task-create rules: `task.write`) checks the project is linked to the
   objective (otherwise 404), the agent is active, of the company and on the platform worker
   (private-pool planners are refused, 409), and that the agent's routes are allowed by the
   execution policy (same rule as runs: ordered routing needs the preferred route allowed). After
   commit it starts the Temporal workflow `planDraft` with a signed work envelope whose run id is
   the draft's `planning_run_id`. A failed hand-off marks the draft failed with the reason.
   The worker (`apps/worker/src/planning.ts`) connects as `aicos_worker` with
   `app.run_id = planning_run_id`; policies let it read only that draft, write only its result
   and proposed tasks, and read only the company model endpoints its recorded routes name. It
   makes one model call with **no tools**, falls back across the recorded routes only on a
   transient failure, adds token usage and cost (endpoint price, else adapter price) to the
   draft, and fails the draft when the answer exceeds the snapshot token or cost limit. The
   activity is never retried (a retry would be charged twice); an unexpected failure is recorded
   by a second activity.
4. **Model output is data.** `parsePlanOutput` (`packages/contracts/src/planning.ts`) accepts one
   JSON object (optionally in one ```json fence) matching the strict `PlanModelOutput` schema
   (≤ 30 tasks, kebab keys, unknown fields refused), unique keys, dependencies on keys of the same
   plan, no cycles. Anything else fails the draft with a reason that names the problem and never
   quotes the model's text. The objective reaches the model as a JSON user message labelled
   untrusted data; the UI shows proposed text as plain text only.
5. **Edit and apply.** `PATCH /v1/plan-drafts/:id` (If-Match) edits tasks by key (title,
   description, acceptance criteria, dependency keys, selected); unknown keys are 400, cycles 409. `POST /v1/plan-drafts/:id/apply` (If-Match, optional Idempotency-Key) creates the
   selected tasks as `proposed` tasks with `source = 'plan_draft'` and `source_ref = draft id`,
   and their `task_dependencies`, in one transaction with audit events. It refuses (409) a
   changed objective version, a project no longer linked, an empty selection, a selected task
   that depends on an unselected one, and cycles; the dependency trigger remains the backstop.
   Applying an applied draft returns it unchanged (no new tasks), so a duplicate apply is
   idempotent even without a key.

## Consequences

- Planning spend is recorded on the draft (`usage.costMicros`), not in `agent_runs`, so the
  Operations usage report and project spend targets (ADR-0051) do not include it yet. Including
  it means summing `plan_drafts.usage` there; it is not done in this change.
- Planning calls do not write `model_call_stats` (that table references `agent_runs`), so they
  do not influence observed routing.
- `vault:` endpoint credentials are not resolved for planning runs (the run-bound secret
  policies are keyed to agent runs); such a route fails the draft with the resolver's reason.
  `env:` references and keyless endpoints work.
- Planning runs only on the platform worker; private pools are refused up front.
- With no reachable model (the local default), every draft ends `failed` with the provider error
  as the reason; nothing is fabricated.
