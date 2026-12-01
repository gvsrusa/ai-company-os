# ADR-0197: An independent, read-only review of a finished run

- **Status:** Accepted
- **Date:** 2026-11-30
- **Owner:** api (run reviews), workflows (begin/finish), contracts, database
- **Source:** tasks/todo.md R2 (and the child work item part of R1)

## Context

The first agent team in the plan is an implementing agent plus an independent reviewer. A
reviewer configured with repository read tools currently enters coding mode, whose completion
calls publication (review passes 31–32). The read-only guarantee must hold outside the prompt.

## Decision

1. **A review is its own run.** `agent_runs.review_of_run_id` names the finished run under review
   (same task and company, composite FK). Review runs are excluded from the one-live-run-per-task
   index, and a new partial unique index allows one live review per reviewed run. The reviewed task
   keeps its own lifecycle.
2. **Pinned input.** `POST /v1/agent-runs/{runId}/reviews {agentId}` (Idempotency-Key, `run.start`)
   requires a succeeded run with a recorded pull request and a different AI employee, and checks
   company admission (ADR-0194). It freezes `run_review_bundles`: base/head commit, the recorded
   final content of each file the run wrote or deleted (capped), the last test log tail and the
   task's acceptance criteria, with a SHA-256 digest. Immutable.
3. **Read-only by construction.** `begin_run` filters a review run's grants to `REVIEW_TOOLS`
   (`task_details`) regardless of the agent's grants and never selects coding mode, so workspace
   preparation, test launches, publication and merge requests are unreachable. The user message is
   the pinned bundle, marked as untrusted data.
4. **Findings.** The final answer must be `{"findings":[…]}` (severity, optional path/line/
   criterion, message; ≤ 50). `finish` stores them in `run_review_findings` (immutable, worker
   RLS bound to the review run). Any other answer fails the review with `review_unparseable` and
   records nothing. An empty list is a valid clean review.
5. **Never moves the reviewed task.** `auth.current_run_owns_task()` returns false for review runs.
6. **Revision binding.** `GET /v1/agent-runs/{runId}/reviews` marks each review `current` only
   while the pull request's recorded head equals the reviewed head. A moved head makes earlier
   findings non-current.

## Not yet

Agent-initiated handoff, mandates and budget shares (3a/3b, R1, R5, R6); durable parent waits (R3);
UI (3c); private-pool coverage test; the legacy TypeScript test worker does not implement review
runs (the suite runs on the Rust workflows).
