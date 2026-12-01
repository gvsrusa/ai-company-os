# ADR-0209: Spans for model spend, outcome reconciliation and cross-agent handoffs

- **Status:** Accepted
- **Date:** 2026-12-01
- **Amends:** ADR-0200
- **Source:** tasks/todo.md 1d (complete path), 5b (cross-agent traces)

## Decision

Migration 0192 adds three trusted span sources to the ADR-0200 outbox, using the same
`trace_span_add` (observer from the login role, allowlisted attributes, no free text):

1. **Model calls.** `model_spend_reservations`: `model.reserved` when a task run's call is
   reserved and `model.settled` / `model.released` / `model.ambiguous` when it ends (route, step,
   attempt, micro-dollars). With admission, lease phases and tool/publication authorizations this
   completes 1d's path from admission to provider reconciliation.
2. **Provider reconciliation.** `run_outcome_checks`: `outcome.watching|unknown|recovered|closed`
   with the workflow status code and check count; `unknown` is an error span.
3. **Cross-agent handoffs.** `run_handoffs`: `handoff.started|refused` on the parent's trace with a
   `platform` link to the child's trace, and `handoff.received` on the child's trace linking back,
   so one objective's agents can be followed across traces.

The span name and attribute allowlists grow accordingly (CHECK constraint and contracts).

## Not yet

Spans from a credential broker (2b), an operator console showing traces, and spans for fence
refusals that do not end the run.

## Amendment (migration 0194)

Every credential broker receipt (ADR-0207) adds one span (`broker.performed`, `broker.failed` or `broker.denied`) to the run's trace in the receipt's transaction. Attributes are method, outcome, status, denial code, credential source and path, and tool sequence; never the request path, host or response. Receipts are written only by the API's service principal, so agents and workers cannot write an authoritative broker observation.
