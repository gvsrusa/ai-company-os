# Company stop-propagation drill — 2026-12-01 (laptop numbers)

Task 5c (scale part), ADR-0198 / ADR-0203. Script: `scripts/stop-drill.ts`.

```
AICOS_API_BIN=target/debug/aicos-api node --env-file=.env --import tsx scripts/stop-drill.ts 10 100 1000
```

Host: macOS Darwin 27.0.0, arm64, 14 CPUs, 36 GiB; Node v24.21.0; PostgreSQL in local Docker;
debug build of `aicos-api`; 10 `aicos_worker` connections. **Laptop numbers, labeled as such; not
a production capacity statement.**

## What the drill does (per size N)

1. Creates N live runs in company A (half `queued`, half `running`, one task each) and 10 in
   company B. Runs are bulk-inserted with SQL: the fence needs a run row, not a model or a worker
   process, so no Temporal workflow is started.
2. Starts a storm of effect authorizations through the real `run_effect_fence` (an insert into
   `run_effect_authorizations` as the run-bound `aicos_worker`, each with the run's own
   `app.run_id`), round-robin over A's runs on 10 connections.
3. After 250 ms pauses company A through `PUT /v1/companies/{id}/admission` (the real API, as the
   owner) while the storm continues, and keeps going until every run of A has made at least one
   attempt that began after the pause was acknowledged.
4. Attempts one effect per run of company B.
5. Resumes A explicitly (owner, through the API) and replays each run's last refused effect with
   the same sequence number twice.

## Results (one run, copied from the script's output)

| Metric                                                        |         N = 10 |        N = 100 |       N = 1000 |
| ------------------------------------------------------------- | -------------: | -------------: | -------------: |
| Arrange runs (SQL)                                            |          19 ms |          39 ms |         371 ms |
| Effect attempts in total                                      |            722 |            913 |           1705 |
| Authorized before the pause decision                          |            693 |            794 |            686 |
| **Authorized at/after the pause decision's time**             |          **0** |          **0** |          **0** |
| Attempts begun after the pause acknowledgement                |             19 |            109 |           1009 |
| … of which admitted                                           |              0 |              0 |              0 |
| Refusals (`run_effect_refused: company_paused`)               |             29 |            119 |           1019 |
| Pause request round trip (API)                                |          14 ms |          28 ms |          18 ms |
| **Pause acknowledged → last refused attempt of the sweep**    |       **6 ms** |      **32 ms** |     **318 ms** |
| Refusal latency p50 / p95                                     | 2.22 / 2.85 ms | 2.70 / 3.71 ms | 2.98 / 4.44 ms |
| Company B effects authorized after A's pause                  |          10/10 |          10/10 |          10/10 |
| After explicit resume: replay of last refused effect admitted |          10/10 |        100/100 |      1000/1000 |
| Second replay of the same effect (duplicate) admitted         |           0/10 |          0/100 |         0/1000 |

Two earlier runs the same day (before a lint-only edit of the script) gave the same invariants
(0 authorized after the pause, 10/10 for company B, 0 duplicates) with sweep times of 6/51/248 ms
and 6/31/297 ms; the spread is laptop noise.

Script verdict line: `{"host":"Darwin 27.0.0 arm64, 14 CPUs, 36 GiB","node":"v24.21.0","connections":10,"ok":true}`.

Refusals exceed "attempts begun after the acknowledgement" because attempts that began between the
decision's commit and the HTTP response reaching the client were refused too.

## Reading

- No effect was authorized after the pause committed at any size: the fence takes `FOR SHARE` on
  the company row that the decision guard locks `FOR NO KEY UPDATE`, so an authorization either
  commits before the pause or waits for it and is refused.
- The sweep time grows with N because every run must make its own next attempt; at 10 connections
  1000 runs were all refused within 318 ms of the acknowledgement. In production a run is refused
  at its next model call, tool call or publication, whenever that happens.
- Another company kept working (10/10 authorized).
- After an explicit owner resume, a worker's re-attempt of the refused effect is authorized once;
  the same (run, kind, seq) again is refused by the unique constraint, so a retry cannot double an
  effect. The platform does not replay refused effects by itself; the drill's worker does.

## Not covered (5c items that remain)

- Real hosted/private workers and Temporal workflows at 100/1000 runs (the drill exercises the
  fence directly; `company-admission.api.test.ts` covers a real worker stopped by a pause).
- A fleet-wide stop by a platform operator (R12) — the drill stops one company.
- Multi-week persistence with time advancement and a wall-clock soak: **not run**.
- Recovery after a crash/restart mid-pause (no API or database restart in this drill).
