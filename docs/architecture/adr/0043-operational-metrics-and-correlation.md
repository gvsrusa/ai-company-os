# ADR-0043: Operational metrics and end-to-end correlation ids

- **Status:** Accepted
- **Date:** 2026-11-17
- **Owner:** platform
- **Requirements:** PRD NFR-008 (availability SLO and its signals), NFR-011 (correlation across
  request, task, run, approval and execution); builds on ADR-0033 (approval policies and gated
  actions), ADR-0036 (outbox relay), ADR-0037 (scheduled reconciliation)

## Context

The control plane had readiness probes on a management port but no request, latency, pool or
backlog signals, so an availability SLO could not be measured or alerted on. The `X-Request-Id`
of an API request reached `audit_events` and `task_transitions`, but the worker recorded a fresh
random id on everything a run did, so a run, the approval request it asked for and the evidence of
the approved action could not be joined to the request that started it.

## Decision

### Metrics (NFR-008)

1. `GET /metrics` is served by the **management** listener (`MGMT_PORT`, bound to 127.0.0.1)
   only, never by the public API port. Prometheus text exposition 0.0.4, written by hand
   (`apps/api/src/health/metrics.ts`); no client-library dependency.
2. Request metrics come from an Express middleware registered after the correlation middleware:
   `http_requests_total{route,method,status_class}` and the histogram
   `http_request_duration_seconds{route,method}` with fixed buckets
   (5 ms … 10 s). `route` is the matched route **template** from the router
   (`req.baseUrl + req.route.path`, e.g. `/v1/tasks/:taskId`); a request that matched no route
   (404 before routing, body-parser rejections) is `unmatched`. Raw paths and ids never become
   label values, so cardinality is bounded by the route table. Methods outside the served set are
   `OTHER`. Only answered requests are counted (`finish`); a client that hangs up first has no
   status to count.
3. Scrape-time gauges: the API process's pg pool (`db_pool_connections{state}`,
   `db_pool_max_connections`, `db_pool_waiting_requests`, via `poolStats(db)` in
   `@aicos/database`), and from the database: `outbox_unpublished_events`, `outbox_lag_seconds`
   (age of the oldest unpublished event, 0 when none),
   `outbox_relay_last_success_timestamp_seconds` and
   `reconciliation_scheduler_last_success_timestamp_seconds`. A loop that never succeeded has no
   sample (never an invented time); `aicos_operational_metrics_up` is 0 when the database did
   not answer within the timeout.
4. Migration 0027: `auth.component_heartbeats` (component CHECK in `outbox_relay`,
   `reconciliation_scheduler`) holds only platform data and is reachable only through two
   SECURITY DEFINER functions granted to `app_runtime`: `auth.record_heartbeat(component)` and
   `auth.operational_metrics()`. The latter reads the outbox across tenants under a dedicated
   `app.definer = 'ops-metrics'` policy for the owner and returns aggregates only (a count and the
   oldest unpublished time): no ids, tenants or payloads leave the function. The relay and the
   scheduler record a heartbeat after each pass that completed, at most every 15 s.

### Correlation (NFR-011)

5. `agent_runs.correlation_id` is the `X-Request-Id` of the request that queued the run (also in
   the `RUN_QUEUED` payload and on `AgentRun.correlationId`). The worker uses it for every audit
   event, outbox event and task transition the run writes (`correlationOf(run)`); runs queued
   before 0027 have none and keep the previous behaviour (a fresh id), never an invented link.
6. `approval_requests.correlation_id`: a person's request records its API request id; for a run's
   request a `BEFORE INSERT` trigger copies the run's id, so the inserting role cannot name
   another. No role can update it.
7. Deciding and executing are separate requests with their own ids. The execution evidence
   summary records both `correlationId` (the asking request, for an agent the run's) and
   `executionCorrelationId`; the `approval_request.executed` / `.failed` audit event is under the
   executing request's id and names `originCorrelationId`. One query on the original id therefore
   finds the run, its transitions, the agent's audit trail, the approval request and the evidence
   of what was executed.

## Consequences

- Prometheus scrapes each API process's management port; histograms aggregate across processes
  with `sum by (le, route)`. SLO, SLIs, error budget and alert rules: `docs/runbooks/slo.md`.
- Metrics live in process memory and reset on restart (counters are monotonic per process, as
  Prometheus `rate()` expects).
- The worker exposes only liveness; the relay is observed through the heartbeat and the outbox
  lag recorded in the database, which is what an operator needs whichever process runs it.
- `operational_metrics()` counts unpublished outbox rows on each scrape; `outbox_unpublished_idx`
  (partial, unpublished only) keeps that proportional to the backlog, not to history.
- `auth.record_heartbeat(component)` is callable by any `app_runtime` session: it checks no
  caller identity, and only the component CHECK limits what it writes. Any code holding the
  runtime credential could therefore record a heartbeat for a loop that is not running and mask
  a stalled relay or scheduler alert. This is accepted because the runtime credential already
  carries the API's full authority. The function writes only a timestamp, reveals nothing and
  cannot touch tenant data. The outbox lag gauge, computed from the outbox itself, is the
  independent signal for the relay. Binding heartbeats to a dedicated role is the upgrade path
  if the loops move to their own credentials.
