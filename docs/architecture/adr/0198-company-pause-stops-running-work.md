# ADR-0198: A company pause also stops running work at its next effect

- **Status:** Accepted
- **Date:** 2026-12-01
- **Amends:** ADR-0194 (company admission), ADR-0092 (run effect fence)
- **Source:** tasks/todo.md slice 1b, R12 (second part)

## Decision

1. Migration 0181 extends `run_effect_fence()` (the gate every model spend reservation, pool job,
   tool authorization and publication of a task run passes, for hosted, private, Rust and legacy
   TypeScript workers) with `company_admission_fence()`: while the run's company is paused it
   raises `run_effect_refused: company_paused: …`. The check takes FOR SHARE on the company row,
   so a concurrent pause and effect serialize. A narrow SECURITY DEFINER helper reads the company
   and decision for the fenced run only and restores the caller's `app.definer`.
2. The workflow ends such a run as failed with that reason. Effects authorized before the pause
   keep their receipts (a model call already sent completes and is recorded).
3. The API refuses with 409 `company_paused`: plan draft creation and retry, baseline check
   requests, and execution of approved actions an agent asked for (`approval_requests.run_id` set).
   Approvals people asked for still execute.
4. Not fenced: reads, reconciliation, alerts, a planner generation already in progress, a
   baseline check already queued, and provider effects already in flight (they are reported by
   their existing receipts or unknown-outcome paths).

## Consequences

The Operations coverage text now lists running work as stopped at its next step.
