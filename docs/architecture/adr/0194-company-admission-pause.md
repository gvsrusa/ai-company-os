# ADR-0194: Pausing admission of new task runs for one company

- **Status:** Accepted
- **Date:** 2026-11-30
- **Owner:** api (task start, plan launch, run intents), contracts, database, web (Operations)
- **Amends:** ADR-0056 (run intents), ADR-0065 (plan launch)
- **Requirements:** OPS-001 (operations), NFR-002 (tenant isolation)
- **Source:** tasks/todo.md slice 1a, R12 (first part)

## Context

An owner had no way to stop new agent work entering one company while investigating spend, a
misbehaving agent or a provider incident. Cancelling runs one at a time leaves a window in which
new starts, plan launches and runs authorized in advance keep arriving. `companies.status =
'paused'` exists but is an unenforced label with no actor, reason or history.

## Decision

1. **Append-only decisions.** Migration 0177 adds `company_admission_decisions` (tenant, company,
   `generation`, `paused`, `reason`, `decided_by`, `created_at`). The highest generation is the
   current state; no row means admitting. A guard accepts only the next generation and only a
   change of state. Rows are immutable. ENABLE+FORCE RLS: active members read; active owners and
   admins insert as themselves. Composite FKs to companies and memberships.
2. **Serialization.** The guard locks the company row `FOR NO KEY UPDATE`. The single shared
   admission path (`tasks::start::create`, used by direct start, plan launch and deferred release)
   takes `FOR SHARE` on the same row and then reads the latest decision in a later statement. A
   start either commits before the pause (and is counted as in flight) or waits and is refused
   with 409 `company_paused`. A missing company row fails closed.
3. **Deferred starts fail.** A run intent released while paused fails with `company_paused`.
   Resume does not revive it, so delayed work needs fresh authorization (see R12).
4. **API.** `GET`/`PUT /v1/companies/{companyId}/admission`. PUT takes `{paused, reason}` with
   If-Match on the generation (`"0"` before any decision): 412 when stale, 409
   `admission_unchanged` for a no-op, 428 without If-Match. Owners and admins only
   (`company.update`). The response lists exact coverage (`covers`, `doesNotCover`), the latest 20
   decisions and counts of work admitted before the decision (queued/running runs, leased private
   jobs, active run intents). Pause and resume are audited (`company.admission_paused` /
   `company.admission_resumed`) with an outbox event `CompanyAdmissionChanged`.
5. **UI.** Operations → Health shows "New task runs" with one row per company, its state, who
   paused it, when and why, in-flight counts and a Pause/Resume dialog that requires a reason and
   states the coverage.

## Not covered (deliberately, stated in the UI)

Runs already queued or running, plan drafting, later execution of approved actions and baseline
test checks. These are slice 1b. Fleet-wide stop and monitor-triggered stops are 5b/5c.

## Consequences

- A restart cannot admit work during a pause: the decision is durable and read in the admission
  transaction.
- Every run admission takes one extra share lock and one indexed read.
- `companies.status = 'paused'` remains descriptive only; it may be retired later.
