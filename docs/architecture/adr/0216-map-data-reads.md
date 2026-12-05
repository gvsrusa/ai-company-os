# ADR-0216: Map data reads and "Give an agent a task"

- **Status:** Accepted (amends ADR-0215)
- **Date:** 2026-12-05
- **Source:** founder request after ADR-0215: executed approvals, an agent's whole run history,
  month-to-date spend against the monthly limit, and a direct "Give <agent> a task" action on
  the canvas map (`/t/[tenantId]/map`, `docs/design/canvas-map.md`).

## Context

ADR-0215 shipped the map read-only on existing endpoints and named four gaps: executed approvals
were not counted, an agent's history was approximated from the project's last 20 runs, spend was
all-time while the hard limit is monthly, and every action meant leaving the map. Closing them
must not widen who can see what, must report the same month the limit is enforced in, and must
use the domain's existing task and run rules.

## Decision

1. **Executed approvals: existing read, no new endpoint.** `GET
/v1/companies/{companyId}/approval-requests?status=executed&limit=100` already returns
   executed gated actions with the requester, the decisions (who approved, under which policy
   version) and the execution (who, when). It needs `approval.read` (owner, admin, member,
   auditor), the same roles as the approval center (`tenant.read`), and rows are tenant-scoped
   by RLS: nobody gains visibility. The map counts the items ("N executed"; "100+" when the page
   is full, with a note that the latest 100 are listed) and lists them in the Approvals inspector
   (title, requested by, approved by, executed by and when), each linking to
   `/t/…/approvals/{id}`. Other decided states (`rejected`, `revoked`, `expired`, `failed`) are
   readable through the same filter; the map shows executed only.
2. **Agent run history: `GET /v1/agents/{agentId}/runs`** (`AgentRunHistory`, cursor paged with
   the shared `ListQuery`: `limit` 1–100, default 25, opaque `cursor`; unknown keys 400). Newest
   first by `(created_at, id)`; the cursor is sealed to `agent-runs:<tenant>:<agent>` so it
   cannot page another list. Each item carries the project and task; `totals` cover every run of
   the agent, not only the page: runs, succeeded (`outcome = completed_unverified`: finished,
   still unverified), failed (`state = failed`), cancelled, live, ended, average seconds from
   queueing to the end over ended runs (null when none ended), prompt and completion tokens,
   cost and the number of projects. Authorization is `run.read` (owner, admin, member, auditor),
   exactly like the project dashboard's recent runs and `/v1/agent-runs/{id}`; tenant isolation
   is the RLS on `agent_runs`, `agents`, `tasks` and `projects` (ENABLE + FORCE, tenant AND
   active member). An agent of another tenant, an unknown agent or a caller without an active
   membership is a uniform 404. Migration 0197 adds `agent_runs_agent_history_idx (tenant_id,
agent_id, created_at DESC, id DESC)` for the page and the totals; no table or policy changes.
3. **Month-to-date spend: the existing spend-limit read.** `GET /v1/projects/{id}/spend-limit`
   already returns `month` (the current UTC calendar month of call authorization, the period
   `auth.model_spend_*` enforces the hard limit in: `settled + held + new <= limit`),
   `settledMicros`, `heldMicros` and `availableMicros` (limit − settled − held, never below 0;
   null while the limit is not enforced this month). The map shows "$X of $Y this month, $Z
   left" with X = settled + held, the number enforcement compares, on the project node and in the
   company, project and work inspectors; when the limit starts later or none is set it says so.
   The all-time figure (dashboard usage) stays, labelled "since the project started". No backend
   change: adding a second month figure would risk disagreeing with enforcement. When the limit
   binds and nothing is available the project node and inspectors show a fail status ("Monthly
   limit used up"; paid runs are refused, free local models still run); less than the policy's
   per-run cost budget left is a wait status. An agent with a policy-allowed paid route (an
   `openai-compatible:<alias>:…` route whose company model endpoint has a price, the run start's
   own rule, read from `/v1/companies/{c}/model-endpoints`) is shown as unable to run.
4. **"Give <agent> a task": composed from existing endpoints in a server action**
   (`apps/web/src/app/map-actions.ts`, `giveTaskAction`), not a new endpoint:
   1. `POST /v1/projects/{id}/tasks` (`task.write`, `TaskCreate`, idempotency key),
   2. read the task again, then `POST /v1/tasks/{id}/transitions` `{to: "ready"}` with
      `If-Match` of the version just read (`task.review`; a stale version is 412),
   3. `POST /v1/tasks/{id}/runs` `{agentId}` (`run.start`, idempotency key `<key>:start`), which
      makes every start check (agent paused or retired, allowed models, tools, admission, spend
      limit, dependencies).
      Atomicity is not required by the domain: a proposed or ready task without a run is a normal
      state a person reaches on the task pages too. A failing step leaves the earlier ones in place
      and the form says exactly what exists, with a link to the task on the map; the form keeps its
      key, so submitting again continues the same task (create replays, the state is re-read, a run
      already started is not started twice). On success the map selects `?node=task:<id>`. The form
      is the repository's `ActionForm` in a `FormOverlay` sheet; the fields are validated with
      `TaskCreate` before any call and the API problems are shown through `fromProblem`. The action
      is hidden with the real reason when there is no project, the viewer is an auditor (a UI hint;
      the API enforces), the agent is paused, none of its models is allowed by the execution
      policy, or the monthly limit is used up and the agent has an allowed paid route. The action
      repeats that last check before step 1 (spend-limit, agent, policy and endpoint reads), so a
      used-up month does not leave a task without a run; the run start stays the authority. The
      run-history list pages with the API cursor in `?runs=` (20 per page).

## Consequences

- One new read endpoint and one index; contracts `AgentRunHistory`/`AgentRunHistoryItem`,
  OpenAPI and `API_ROUTES` list it. Tests: `tests/integration/map-data-reads.api.test.ts`
  (history, paging, roles, other tenant, no membership; the give-a-task steps with wrong role,
  stale version, other tenant), an executed-list case in `approvals.api.test.ts`, contract unit
  tests, layout unit tests and `tests/e2e/canvas-map.spec.ts`.
- The map is no longer strictly read-only (ADR-0215 decision 5): it has this one action, which
  reuses the API's own rules and duplicates no existing page's form logic beyond the three
  calls. Every other action still links to the full page.
- The agent node on the canvas still summarises the project's last 20 runs, labelled "N recent
  runs in <project>"; the inspector's stats and history are the agent's whole history.
- Executed approvals beyond 100 are not counted exactly; the map says "100+".
