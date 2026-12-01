# ADR-0196: Durable phase timings of private pool jobs

- **Status:** Accepted
- **Date:** 2026-11-30
- **Owner:** database, api (pool protocol, run inspector, /metrics), workflows (hosted pool wait),
  worker (TypeScript pool wait), contracts
- **Amends:** ADR-0046 (pool protocol), ADR-0162 (lease attempts), ADR-0027 observability
- **Requirements:** RUN-012 (private pools), OPS-001 (operations), NFR-002 (tenant isolation)
- **Source:** tasks/todo.md W1 and the baseline part of 1d

## Context

A private pool job is placed by the hosted activity (`crates/workflows/src/activities/pool_job.rs`,
and the TypeScript `poolJob`), leased over HTTPS by a private worker, answered, and then noticed by
the hosted activity, which polls every 500 ms while holding an activity slot. Before changing how
pending jobs wait (W2), an operator needs to tell whether a job waited for pickup, ran on a leased
worker, or waited for the platform to observe completion, and the path has to be reconstructable
after a restart. `pool_jobs` already had `created_at`, `leased_at` (latest lease only) and
`finished_at`; `pool_job_attempts` (ADR-0162) had each lease's start, grants and end. Missing: when
the hosted activity observed the result, pickup timeouts and their reason, refused renewals, a
per-phase observer, the run's correlation id on the records, and any metrics.

## Decision

1. **Phase records.** Migration 0179 adds append-only `pool_job_phases`: one row per phase
   (`queued`, `leased`, `renewed`, `renewal_refused`, `lease_ran_out`, `completed`, `failed`,
   `expired`, `cancelled`, `worker_stopped`, `pickup_timeout`, `observed`) with the job id and
   attempt (the stable effect id), run id, the run's correlation id (copied by the database from
   `agent_runs.correlation_id`, never from a caller), the database clock `at`, `duration_ms`
   (pickup wait, lease held, or observation lag depending on the phase), a bounded `detail`, and
   `polls` (poll transactions of the hosted wait). Immutable; ENABLE+FORCE RLS; members read
   their tenant's rows (tenant + active membership); composite FKs to `pool_jobs`, `worker_pools`
   and `agent_runs`. `queued`, `observed` and `pickup_timeout` are kept once per job and
   `renewal_refused` once per attempt, so repeats cannot grow the table.
2. **Writers.** A trigger on `pool_jobs` records every queue, lease, renewal, re-queue, expiry,
   answer and cancellation whatever path made it (pool-token definers, the hosted activity, a
   member cancelling a run). A trigger on `pool_job_stop_reports` records `worker_stopped`. Two
   definers: `auth.pool_job_observed` (the run-bound `aicos_worker` only, for its own run's job:
   `observed` once the job finished, or `pickup_timeout` with `passed_over`/`no_worker`) and
   `auth.worker_pool_renewal_refused` (the API after `auth.worker_pool_job_report` refused a
   renewal; only a job of the pool whose token matched; the lease id is kept only when it names
   one of the job's attempts).
3. **Who observed each phase.** `observer` is `pool_api` (the platform serving a pool worker's
   request, i.e. `app.definer = 'pool-jobs'`), `hosted_activity` (session role `aicos_worker`) or
   `platform`. `source` is `platform` or `worker`; only `worker_stopped` is a worker's claim, and
   only it may carry `worker_reported_at` (the worker's clock, kept apart from the server's `at`).
   Correlation ids, lease ids and the worker's timestamps grant nothing: authority stays with the
   pool token, the lease check in the definers and the tenant/run scope.
4. **Operator read.** `GET /v1/agent-runs/{runId}/pool-timeline` (permission `run.read`, so
   auditors read it): per job, the ordered phases with observer, source, durations, detail, polls
   and correlation id, plus `waits` (pickup, lease held, observation lag) and `historyComplete`
   (false for jobs queued before 0179). At most 50 jobs and 2,000 phases (`truncated`). Lease ids
   are not exposed. Another tenant gets 404.
5. **Metrics.** `/metrics` on the management listener adds, from `auth.pool_job_phase_metrics()`
   (aggregates only): histograms `aicos_pool_job_pickup_wait_seconds{kind}`,
   `aicos_pool_job_lease_held_seconds{kind,outcome}`,
   `aicos_pool_job_completion_observation_lag_seconds{kind}`; counters
   `aicos_pool_job_pickup_timeouts_total{reason}`, `aicos_pool_job_lease_expiries_total{kind}`,
   `aicos_pool_job_renewals_refused_total{reason}` (leases with a refused renewal),
   `aicos_pool_job_renewals_total{kind}`, `aicos_pool_job_wait_polls_total{kind}`; gauge
   `aicos_pool_activity_slots_waiting{state=queued|leased|unobserved}`; `aicos_pool_metrics_up`.
   Labels are job kind and bounded enums only (values outside `[a-z_]` fold to `other`); no
   tenant, job or run ids. Because the series come from durable rows they survive an API restart
   and every replica reports the same totals: aggregate replicas with `max`, not `sum`.
6. **Baseline.** `scripts/pool-wait-baseline.ts` runs a fixed-capacity workload against fast,
   slow and unavailable pools and prints configuration, counts, p50/p95/max per phase and slot
   seconds; the first local run is in `docs/runbooks/pool-wait-baseline-2026-11-30.md`.

## Consequences

- The "trusted exporter" is, for now, the API reading the database. There is **no** external
  OpenTelemetry exporter or collector; 1d stays open for that (and for model/tool authorization
  and provider reconciliation timings, which this ADR does not instrument).
- Each phase is one more insert in the transaction that made it (one per lease, renewal, answer;
  one per job for queue and observation). The hosted activity's observation shares the poll
  transaction; a pickup timeout is one small extra transaction.
- `/metrics` scans `pool_job_phases` per scrape (2 s timeout; `aicos_pool_metrics_up 0` when it
  does not answer). Acceptable at current volume; if it grows, roll the aggregates into a
  summary table (W2/R4 decision).
- Planning and baseline-check pool jobs get queue/lease/answer phases from the trigger but no
  `observed`/`pickup_timeout` (their waits are separate activities); the gauge's `unobserved`
  state counts run jobs only.
- Not covered: export gaps under collector outage (R10), many-tenant bursts (R4).
