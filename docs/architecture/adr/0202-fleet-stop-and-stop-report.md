# ADR-0202: An operator-only fleet stop and a stop report

- **Status:** Accepted
- **Date:** 2026-12-01
- **Amends:** ADR-0194, ADR-0198 (company admission), ADR-0201 (mandates)
- **Source:** tasks/todo.md 5b (stop report), R12

## Decision

1. **Fleet stop** (migration 0185). `platform_stop_decisions` is append-only and outside tenant
   data; no tenant role can read or write it. Only the deployment operator, holding the migration
   owner credential, can call `ops.fleet_stop(reason, operator)` / `ops.fleet_resume(…)`, exposed
   as `aicos-api fleet-stop "<reason>"` / `fleet-resume "<reason>"` (with `DATABASE_OWNER_URL`).
   Stopping twice or resuming a running fleet fails with `fleet_unchanged`.
2. **Enforcement.** `platform_stop_fence()` runs first in `run_effect_fence()` and refuses with
   `run_effect_refused: fleet_stopped`; `company_admission::require_open` refuses new runs, plan
   drafts, baseline checks, mandates and agent-originated approval execution with 409
   `fleet_stopped`. Both take the same advisory lock (shared) that a decision takes exclusively,
   so an effect either commits before the stop or waits and is refused.
3. **Visibility.** `platform_stop_state()` exposes stopped/since (no reason text, which may name
   an incident) to every tenant. `CompanyAdmission.fleet` carries it, and Operations shows a
   banner.
4. **Stop report.** `GET /v1/tenants/{tenantId}/stop-report` lists, per company, whether new work
   is paused, runs still queued/running, leased private jobs and the next lease expiry, runs
   stopped at their next effect since the decision, outcomes still unknown, and revoked mandates
   (objective scope). Operations shows these lines on a paused company.
5. **Scopes.** Objective: revoke its mandate (ADR-0201). Company: admission pause (ADR-0194/0198).
   Fleet: this ADR. Each resume creates fresh authority; deferred work authorized before a stop
   fails rather than replaying.

## Not yet

A web UI for the operator (the CLI is the only path by design until an operator console with its
own identity exists), monitor-triggered stops (R11/5c), and propagation drills at scale (5c).
