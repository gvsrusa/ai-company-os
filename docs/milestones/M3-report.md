# Milestone 3 report — Agent execution

**Date:** 2026-11-17. **Status:** exit gate met (engineering).

## Exit gate (PRD §20)

"Recoverable bounded run with denied-tool and cancellation tests."

| Gate item    | Proof                                                                                                                                                                                                                |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Recoverable  | `tests/integration/runtime-recovery.test.ts`: the production worker is killed with SIGKILL during a real model call (Ollama `qwen3:4b`). A new worker process completes the run with no duplicate or missing events. |
| Bounded      | Step, tool-call, token and duration budgets are enforced in workflow code (`budget_exhausted` tests for steps and tool calls).                                                                                       |
| Denied tool  | A non-granted tool and an invented tool (`shell_exec`) produce `TOOL_REJECTED`, never `TOOL_SUCCEEDED`. The worker re-checks the run's stored grants on every call.                                                  |
| Cancellation | The API cancels the Temporal workflow. The heartbeating activity aborts the model request, `RUN_CANCELLED` is recorded and the task returns to `ready`.                                                              |

## Delivered

- **Migration `0004_runtime`:**
  - Tables: agents, execution_policies, tasks, task_transitions (append-only), agent_runs and run_events (immutable, unique sequence per run).
  - A database trigger enforces the SAD §9.1 task state machine. A worker can never accept work (WORK-005).
- **Worker identity (ADR-0023):** `aicos_worker`, confined by RLS to the run in an HMAC-signed work envelope.
- **`packages/agent-runtime`:**
  - Envelope signing.
  - Capability intersection (agent ∩ company policy ∩ implemented tools).
  - Budget accounting.
  - Provider-neutral `ModelAdapter`, with the Ollama adapter (local, no data leaves the host).
  - Untrusted wrapping of tool output.
- **`apps/worker` (Temporal, ADR-0006):**
  - Deterministic `agentRun` workflow.
  - Activities `startRun`, `modelStep` (heartbeats), `runTool` (server-side authorization) and `finishRun` (idempotent outcome, task transition, audit and outbox).
  - Health port 4002.
- **API:** 13 routes for agents, execution policy (If-Match, conservative defaults), tasks (human-only transitions), runs (202 + dispatch), events and cancel.
  - If dispatch fails, the run is recorded as `dispatch_failed` and the task goes back to ready, so it is never left hanging.
- **Web:**
  - AI employees and policy page.
  - Project tasks.
  - Task record with review decision and history.
  - Live run inspector: events, budgets vs usage, actual adapter, and output marked _unverified_.

## Tests (clean clone, fresh volume, `pnpm verify`, exit 0)

| Suite                                                           | Result                                                            |
| --------------------------------------------------------------- | ----------------------------------------------------------------- |
| Unit                                                            | 256 passed                                                        |
| DB-backed (incl. runtime, worker RLS, recovery with real model) | 166 passed, 1 conditional skip (the "Ollama unreachable" variant) |
| Browser + axe (production builds, real worker + real model)     | 5 passed                                                          |
| Restore drill, persistence, secret scan                         | pass                                                              |

Bugs caught by tests:

- `RUN_CANCELLED` reused the sequence number of an in-flight model call and was silently dropped. Fixed by reserving sequence numbers before awaiting.
- The run record named the adapter the API assumed. The worker now records the adapter that actually ran.
- The worker never started in e2e because Playwright reused another service's URL. The worker now has its own health endpoint.

## Known limits

- Only local Ollama routes are served. A route for another provider fails the run explicitly. Hosted providers need credentials (not available here).
- Tools are read-only (`catalog_search`, `task_details`). Write-capable tools come with the M4 sandbox.
- Temporal runs as the dev server with SQLite. Production needs a clustered deployment and a history retention policy.
- Cost is shown as "local inference, no metered cost". No pricing table exists for hosted models yet.
- On CI without Ollama, the real-model browser journey and the recovery test skip visibly. The scripted-model suite still runs.
