# Performance smoke (NFR-005)

`set -a; source .env; set +a; pnpm tsx scripts/perf-smoke.ts` with the API running
(`pnpm --filter @aicos/api start`). Target: p95 < 500 ms for common CRUD and list calls under
the documented local load, excluding model calls. Documented, not gated; the script exits
non-zero when any call fails. The same latencies are visible per route template in production
through `http_request_duration_seconds` (docs/runbooks/slo.md).

## 2026-12-09 — Cowork batch 7 (debug API build)

The API ran from the debug binary `target/debug/aicos-api` on macOS arm64 with 14 CPUs,
Node 24.21.0 and local Docker PostgreSQL. At concurrency 10, the smoke test made 200
requests per endpoint. All 5,200 requests completed with 0 failures. The highest p95
was 83.7 ms on `GET /v1/me`, well below the 500 ms target.

| Endpoint                                  | p50     | p95     | max      |
| ----------------------------------------- | ------- | ------- | -------- |
| GET /v1/me                                | 60.3 ms | 83.7 ms | 101.5 ms |
| GET /v1/tenants/:id/companies             | 6.8 ms  | 10.7 ms | 11.4 ms  |
| GET /v1/companies/:id                     | 7.2 ms  | 9.8 ms  | 10.7 ms  |
| POST /v1/companies/:id/projects           | 28.2 ms | 41.5 ms | 63.9 ms  |
| POST /v1/projects/:id/tasks               | 9.5 ms  | 20.8 ms | 21.8 ms  |
| POST /v1/projects/:id/requirements        | 22.6 ms | 31.4 ms | 45.0 ms  |
| GET /v1/companies/:id/projects            | 9.0 ms  | 13.9 ms | 18.5 ms  |
| GET /v1/projects/:id/tasks                | 11.6 ms | 17.1 ms | 18.3 ms  |
| GET /v1/projects/:id/requirements         | 33.5 ms | 45.6 ms | 47.6 ms  |
| GET /v1/projects/:id/dashboard            | 12.6 ms | 28.3 ms | 29.0 ms  |
| GET /v1/projects/:id/timeline             | 8.1 ms  | 19.4 ms | 20.0 ms  |
| GET /v1/projects/:id/capability-queue     | 7.0 ms  | 8.9 ms  | 10.0 ms  |
| GET /v1/companies/:id/objectives          | 7.3 ms  | 10.1 ms | 10.7 ms  |
| GET /v1/companies/:id/agents              | 7.3 ms  | 9.5 ms  | 11.7 ms  |
| GET /v1/companies/:id/approval-policies   | 7.5 ms  | 10.8 ms | 11.4 ms  |
| GET /v1/companies/:id/approval-requests   | 7.9 ms  | 13.1 ms | 13.6 ms  |
| GET /v1/companies/:id/signals             | 7.5 ms  | 12.5 ms | 13.0 ms  |
| GET /v1/companies/:id/service-ownership   | 6.8 ms  | 12.2 ms | 12.6 ms  |
| GET /v1/companies/:id/policy-attestations | 7.3 ms  | 11.1 ms | 11.9 ms  |
| GET /v1/companies/:id/drift-findings      | 7.5 ms  | 10.2 ms | 11.4 ms  |
| GET /v1/companies/:id/design-systems      | 7.3 ms  | 9.4 ms  | 11.1 ms  |
| GET /v1/companies/:id/knowledge/search    | 7.7 ms  | 16.4 ms | 16.9 ms  |
| GET /v1/tenants/:id/approvals             | 7.5 ms  | 17.5 ms | 18.0 ms  |
| GET /v1/tenants/:id/audit-events          | 12.1 ms | 15.7 ms | 17.0 ms  |
| GET /v1/tenants/:id/operations            | 8.3 ms  | 18.4 ms | 19.1 ms  |
| GET /v1/blueprints                        | 6.9 ms  | 9.9 ms  | 11.4 ms  |

## 2026-11-17 — after the PRD-completion tasks (1–15)

Environment: macOS arm64 (Apple M4 Max, 14 CPU), Node 24.21, API from the production build
(`node dist/main.js`), PostgreSQL 17 in Docker, Keycloak 26 in Docker, concurrency 10, n = 200
per endpoint. The run creates its own tenant, then 200 projects, 200 tasks and 200 requirements
before measuring the lists, so the list endpoints page over real rows (the tenant audit trail
holds 600+ events).

| Endpoint                                  | p50     | p95     | max     |
| ----------------------------------------- | ------- | ------- | ------- |
| GET /v1/me                                | 6.6 ms  | 10.8 ms | 18.2 ms |
| GET /v1/tenants/:id/companies             | 5.9 ms  | 9.2 ms  | 10.5 ms |
| GET /v1/companies/:id                     | 6.2 ms  | 8.5 ms  | 9.6 ms  |
| POST /v1/companies/:id/projects           | 8.1 ms  | 14.9 ms | 16.1 ms |
| POST /v1/projects/:id/tasks               | 8.4 ms  | 15.8 ms | 16.6 ms |
| POST /v1/projects/:id/requirements        | 21.7 ms | 29.1 ms | 34.5 ms |
| GET /v1/companies/:id/projects            | 6.8 ms  | 8.7 ms  | 9.3 ms  |
| GET /v1/projects/:id/tasks                | 8.5 ms  | 11.4 ms | 13.2 ms |
| GET /v1/projects/:id/requirements         | 14.7 ms | 17.7 ms | 18.6 ms |
| GET /v1/projects/:id/dashboard            | 14.8 ms | 24.6 ms | 25.9 ms |
| GET /v1/projects/:id/timeline             | 8.3 ms  | 13.1 ms | 13.6 ms |
| GET /v1/projects/:id/capability-queue     | 6.4 ms  | 8.3 ms  | 10.1 ms |
| GET /v1/companies/:id/objectives          | 6.8 ms  | 9.0 ms  | 10.5 ms |
| GET /v1/companies/:id/agents              | 6.6 ms  | 8.2 ms  | 9.0 ms  |
| GET /v1/companies/:id/approval-policies   | 11.5 ms | 13.2 ms | 14.1 ms |
| GET /v1/companies/:id/approval-requests   | 6.4 ms  | 9.1 ms  | 10.3 ms |
| GET /v1/companies/:id/signals             | 6.9 ms  | 11.8 ms | 12.2 ms |
| GET /v1/companies/:id/service-ownership   | 6.5 ms  | 13.0 ms | 14.8 ms |
| GET /v1/companies/:id/policy-attestations | 6.7 ms  | 9.1 ms  | 10.1 ms |
| GET /v1/companies/:id/drift-findings      | 7.8 ms  | 12.1 ms | 12.5 ms |
| GET /v1/companies/:id/design-systems      | 7.0 ms  | 10.3 ms | 11.9 ms |
| GET /v1/companies/:id/knowledge/search    | 7.5 ms  | 12.0 ms | 12.8 ms |
| GET /v1/tenants/:id/approvals             | 9.3 ms  | 15.0 ms | 16.7 ms |
| GET /v1/tenants/:id/audit-events          | 8.3 ms  | 13.0 ms | 16.7 ms |
| GET /v1/tenants/:id/operations            | 17.6 ms | 20.7 ms | 23.8 ms |
| GET /v1/blueprints                        | 5.8 ms  | 7.5 ms  | 7.9 ms  |

Result: every p95 is below 500 ms (highest: 29.1 ms, adding a requirement, which allocates the
next requirement key under a per-project lock). No failures.

## 2026-11-17 — M1 baseline

| Environment                                                                               | Endpoint                        | n   | p50    | p95     |
| ----------------------------------------------------------------------------------------- | ------------------------------- | --- | ------ | ------- |
| macOS arm64, 14 CPU, Node 24.21, API via tsx (dev), Postgres 17 in Docker, concurrency 10 | GET /v1/me                      | 200 | 4.3 ms | 8.2 ms  |
|                                                                                           | GET /v1/tenants/:id/companies   | 200 | 6.5 ms | 8.2 ms  |
|                                                                                           | GET /v1/companies/:id           | 200 | 5.6 ms | 8.3 ms  |
|                                                                                           | POST /v1/companies/:id/projects | 200 | 7.4 ms | 10.2 ms |

Not representative of production: single laptop, warm caches, no network latency, small tables.
