# Control-plane SLO (NFR-008)

Signals come from `GET /metrics` on each API process's management port (`MGMT_PORT`, bound to
127.0.0.1; scrape it from the host or a sidecar, never expose it publicly). Format and label
rules: ADR-0043. Example scrape job:

```yaml
scrape_configs:
  - job_name: aicos-api
    scrape_interval: 15s
    static_configs:
      - targets: ['127.0.0.1:4001'] # one per API process
```

## Objective

| SLO                          | Target                       | Window              |
| ---------------------------- | ---------------------------- | ------------------- |
| Control-plane availability   | **99.9 %** of valid requests | calendar month      |
| Control-plane latency (CRUD) | 99 % of requests < 500 ms    | calendar month      |
| Event delivery freshness     | outbox lag < 5 min           | 99.9 % of the month |

"Control plane" is the authenticated `/v1` API that the web app and integrations call. Agent
model calls, sandbox executions and provider (GitHub) round-trips are excluded: they run in the
worker, not in an API request, except for explicit provider actions (execute, refresh, sync),
whose latency is dominated by the provider and is excluded from the latency SLO by route.

### Error budget

99.9 % over 30 days allows **43.2 minutes** of full unavailability, or 0.1 % of requests failing
(1 in 1,000). Budget consumed = `1 - SLI` over the month divided by `0.001`.

| Budget left | Policy                                                                       |
| ----------- | ---------------------------------------------------------------------------- |
| > 50 %      | Normal releases.                                                             |
| 25–50 %     | Releases need a named rollback plan; no schema migrations on Fridays.        |
| < 25 %      | Only fixes that restore reliability or security ship until the budget heals. |
| exhausted   | Release freeze; incident review of every budget-burning event (OPS-005).     |

## SLIs

**Availability** (good = answered without a server error). 4xx are the caller's errors and count
as good; `unmatched` (no route) is excluded; liveness probes are excluded.

```promql
# Ratio of good requests over a window (here 30d).
sum(rate(http_requests_total{route=~"/v1/.*",status_class!="5xx"}[30d]))
/
sum(rate(http_requests_total{route=~"/v1/.*"}[30d]))
```

**Latency** (good = answered within 500 ms; 0.5 is a bucket boundary).

```promql
sum(rate(http_request_duration_seconds_bucket{route=~"/v1/.*",le="0.5"}[30d]))
/
sum(rate(http_request_duration_seconds_count{route=~"/v1/.*"}[30d]))
```

Routes that call a provider synchronously are excluded from the latency SLI with
`route!~".*/(execute|refresh|sync|sync-builds|verify)$"`.

**Event freshness**: `outbox_lag_seconds < 300`.

**Supporting saturation signals** (not SLIs): `db_pool_waiting_requests`,
`db_pool_connections{state="busy"} / db_pool_max_connections`, `outbox_unpublished_events`.

## Alert rules

Multi-window, multi-burn-rate alerts on the availability SLO (Google SRE workbook, chapter 5).
A burn rate of 14.4 spends 2 % of the monthly budget in one hour; 6 spends 5 % in six hours.

```yaml
groups:
  - name: aicos-control-plane-slo
    rules:
      - record: aicos:availability_errors:ratio_rate5m
        expr: |
          sum(rate(http_requests_total{route=~"/v1/.*",status_class="5xx"}[5m]))
          / sum(rate(http_requests_total{route=~"/v1/.*"}[5m]))
      - record: aicos:availability_errors:ratio_rate1h
        expr: |
          sum(rate(http_requests_total{route=~"/v1/.*",status_class="5xx"}[1h]))
          / sum(rate(http_requests_total{route=~"/v1/.*"}[1h]))
      - record: aicos:availability_errors:ratio_rate30m
        expr: |
          sum(rate(http_requests_total{route=~"/v1/.*",status_class="5xx"}[30m]))
          / sum(rate(http_requests_total{route=~"/v1/.*"}[30m]))
      - record: aicos:availability_errors:ratio_rate6h
        expr: |
          sum(rate(http_requests_total{route=~"/v1/.*",status_class="5xx"}[6h]))
          / sum(rate(http_requests_total{route=~"/v1/.*"}[6h]))

      - alert: ControlPlaneErrorBudgetFastBurn
        expr: |
          aicos:availability_errors:ratio_rate1h > (14.4 * 0.001)
          and aicos:availability_errors:ratio_rate5m > (14.4 * 0.001)
        labels: { severity: page }
        annotations:
          summary: 'API 5xx ratio burns the monthly error budget 14x too fast'
          runbook: docs/runbooks/slo.md
      - alert: ControlPlaneErrorBudgetSlowBurn
        expr: |
          aicos:availability_errors:ratio_rate6h > (6 * 0.001)
          and aicos:availability_errors:ratio_rate30m > (6 * 0.001)
        labels: { severity: page }
        annotations:
          summary: 'API 5xx ratio burns the monthly error budget 6x too fast'

      - alert: ControlPlaneDown
        # No API process scraped successfully (process down or management port unreachable).
        expr: absent(up{job="aicos-api"} == 1)
        for: 2m
        labels: { severity: page }

      - alert: ControlPlaneLatencyHigh
        expr: |
          histogram_quantile(0.95,
            sum by (le) (rate(http_request_duration_seconds_bucket{
              route=~"/v1/.*", route!~".*/(execute|refresh|sync|sync-builds|verify)$"}[10m])))
          > 0.5
        for: 10m
        labels: { severity: ticket }
        annotations:
          summary: 'p95 of control-plane CRUD above 500 ms (NFR-005)'

      - alert: DatabaseUnreachableFromApi
        expr: aicos_operational_metrics_up == 0
        for: 2m
        labels: { severity: page }

      - alert: DatabasePoolSaturated
        expr: max(db_pool_waiting_requests) > 0
        for: 5m
        labels: { severity: ticket }
        annotations:
          summary: 'Requests are queueing for a database connection; raise DATABASE_POOL_MAX or add processes'

      - alert: OutboxLagHigh
        expr: max(outbox_lag_seconds) > 300
        for: 5m
        labels: { severity: page }
        annotations:
          summary: 'Events are not being delivered (relay stopped, or a subscriber keeps failing)'

      - alert: OutboxRelayStalled
        # The relay records a heartbeat at most every 15 s while it runs; 5 minutes without one
        # means no relay process is passing (or none was ever started: absent()).
        expr: |
          (time() - max(outbox_relay_last_success_timestamp_seconds) > 300)
          or absent(outbox_relay_last_success_timestamp_seconds)
        for: 5m
        labels: { severity: page }

      - alert: ReconciliationSchedulerStalled
        # Only where RECONCILIATION_SCHEDULER=true.
        expr: |
          (time() - max(reconciliation_scheduler_last_success_timestamp_seconds) > 900)
          or absent(reconciliation_scheduler_last_success_timestamp_seconds)
        for: 5m
        labels: { severity: ticket }
```

## Responding

| Alert                         | First checks                                                                                                                                                          |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Error budget burn             | Which `route` has the 5xx (`topk(5, sum by (route) (rate(http_requests_total{status_class="5xx"}[5m])))`); API logs by `correlationId`; database and Keycloak health. |
| ControlPlaneDown              | Process alive? `curl 127.0.0.1:$MGMT_PORT/health/ready`; database reachability (`aicos_operational_metrics_up`).                                                      |
| Latency                       | `db_pool_waiting_requests`, slow queries (`pg_stat_statements`), the route in the histogram.                                                                          |
| Outbox lag / relay stalled    | Worker running with `RELAY_DATABASE_URL`? Worker logs `outbox relay pass failed`; dead-lettered deliveries in `event_deliveries`.                                     |
| Reconciliation stalled        | `RECONCILIATION_SCHEDULER=true` on at least one API process; API logs `reconciliation scheduler pass failed`.                                                         |
| Tracing a single user's error | The `X-Request-Id` the client saw is the `correlationId` in logs, `audit_events.correlation_id`, `agent_runs.correlation_id` and approval evidence (NFR-011).         |
