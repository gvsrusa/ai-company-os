# ADR-0006: Temporal for durable agent runs

- **Status:** Accepted for M3 (SAD §21 recommendation)
- **Date:** 2026-11-17
- **Requirements:** RUN-004, NFR-003, NFR-004, SAD §10.1

## Context

Agent runs make slow, failure-prone model and tool calls and must survive worker crashes,
support cancellation and never duplicate side effects.

## Decision

Temporal (TypeScript SDK 1.25; server via `temporal server start-dev` with SQLite persistence
locally). One workflow per run (`agent-run-<runId>`); model calls, tool calls and database writes
are activities. The model activity heartbeats every 5 s (heartbeat timeout 20 s) so a dead
worker is detected quickly and cancellation aborts the in-flight model request. Event sequence
numbers are reserved in workflow code before awaiting an activity and written with
`ON CONFLICT DO NOTHING`, so retries and interruptions never duplicate or drop events.

## Alternatives considered

Homemade job table + poller (re-implements retries, timers, cancellation and replay); BullMQ
(adds Redis, weaker replay semantics).

## Trade-offs and costs

Extra service to operate; workflow code must stay deterministic; history stores prompts and tool
results (retention to be set before beta).

## Verification

`tests/integration/runtime.api.test.ts` (budgets, cancellation, denied tools, forgery),
`tests/integration/runtime-recovery.test.ts` (SIGKILL of the worker mid-model-call → completion).

## Re-evaluation trigger

Production deployment (move from dev server to a managed/clustered Temporal) or history-size limits.
