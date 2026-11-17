# Performance smoke (NFR-005)

`pnpm tsx scripts/perf-smoke.ts` with the API running. Target: p95 < 500 ms for common CRUD
under the documented local load, excluding model calls. Documented, not gated.

| Date       | Environment                                                                               | Endpoint                        | n   | p50    | p95     |
| ---------- | ----------------------------------------------------------------------------------------- | ------------------------------- | --- | ------ | ------- |
| 2026-11-17 | macOS arm64, 14 CPU, Node 24.21, API via tsx (dev), Postgres 17 in Docker, concurrency 10 | GET /v1/me                      | 200 | 4.3 ms | 8.2 ms  |
|            |                                                                                           | GET /v1/tenants/:id/companies   | 200 | 6.5 ms | 8.2 ms  |
|            |                                                                                           | GET /v1/companies/:id           | 200 | 5.6 ms | 8.3 ms  |
|            |                                                                                           | POST /v1/companies/:id/projects | 200 | 7.4 ms | 10.2 ms |

Not representative of production: single laptop, warm caches, no network latency, tiny tables.
