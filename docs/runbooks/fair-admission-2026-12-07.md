# Fair admission under a burst and a wake — 2026-12-07 (ADR-0221, R4 rerun)

> **Not qualified.** These runs were taken on a laptop shared with several other agents that were
> building and testing at the same time (Docker Desktop, debug builds, free disk between 3.6 and
> 9 GiB). They show shape, not capacity. The gate (tenant B p95 ≤ 2 s on both clocks, three
> consecutive runs, for both the 1000-run burst and the 1000-wake case) is **not met for the
> burst** and **not demonstrated for three consecutive wake runs**. Rerun on a quiet machine.

## Command

As in `burst-bench-2026-12-01.md`, with the admission settings below. The burst and the wake were
run separately so a slow arrangement could not end a run (run 1 of the combined script ended
with a Keycloak 401 after a 19-minute arrangement of 1,040 mandated objectives):

```sh
# burst
BENCH_BURSTS=1000 BENCH_PARKED= BENCH_DRILL=0 BENCH_MIN_FREE_GIB=3 \
AICOS_API_BIN=$PWD/target/debug/aicos-api AICOS_WORKFLOW_WORKER_BIN=$PWD/target/debug/aicos-workflow-worker \
  pnpm exec tsx --tsconfig scripts/pool-wait-baseline.tsconfig.json scripts/burst-bench.ts
# wake
BENCH_BURSTS= BENCH_PARKED=1000 BENCH_DRILL=0 BENCH_MIN_FREE_GIB=3 … (same)
```

Admission: `ADMISSION_CAPACITY=32`, `ADMISSION_HEADROOM=4` unless stated; the API runs the
scheduler (`ADMISSION_SCHEDULER=true`, 250 ms). Clocks: **request→start** =
`agent_runs.created_at` → `RUN_STARTED`; **queue→start** = `admission_requests.queued_at` →
`RUN_STARTED`; **held** = not admitted at its first decision. Baseline (2026-12-01, no
admission): B request→start p95 **68.1 s**, A drained in 281.5 s.

## 1000-run burst (tenant A), tenant B one run per second

| run | build                                                              | A drained s | A throughput runs/s | A held | B n | B request→start p50/p95/max s | B queue→start p50/p95/max s | B held | B held: queue→admitted p50/p95 s | notes                                     |
| --- | ------------------------------------------------------------------ | ----------- | ------------------- | ------ | --- | ----------------------------- | --------------------------- | ------ | -------------------------------- | ----------------------------------------- |
| r1  | first cut (headroom only for a tenant with 0 slots)                | 606.4       | 1.6                 | 946    | 340 | 0.726 / 8.020 / 15.045        | 0.694 / 7.971 / 14.984      | 106    | –                                |                                           |
| c1  | headroom for tenants under 4 slots; lease released by the decision | 134.5       | 7.5                 | 934    | 129 | 1.445 / 7.239 / 16.503        | 1.419 / 7.222 / 16.475      | 23     | –                                |                                           |
| c2  | same                                                               | 293.4       | 3.4                 | 899    | 292 | 0.075 / 5.044 / 7.891         | 0.041 / 5.019 / 7.865       | 22     | –                                |                                           |
| c3  | same                                                               | 297.7       | 3.4                 | 887    | 288 | 0.054 / 5.060 / 11.131        | 0.032 / 5.041 / 11.113      | 20     | –                                |                                           |
| d1  | same                                                               | 286.2       | 3.5                 | 891    | 276 | 0.066 / 3.995 / 9.016         | 0.037 / 3.953 / 9.000       | 14     | 0.832 / 6.247                    |                                           |
| e1  | capacity 12, headroom 4                                            | 165.9       | 6.0                 | 915    | 142 | 0.138 / 3.851 / 9.428         | 0.116 / 3.801 / 9.408       | 6      | 0.589 / 1.943                    | B saw 503 `not_ready` (execution service) |
| f1  | capacity 32, scheduler parallelism 2 (final)                       | 226.6       | 4.4                 | 898    | 218 | 0.102 / 5.298 / 183.883       | 0.085 / 5.271 / 183.858     | 10     | 0.315 / 1.489                    | B saw 503 `not_ready`                     |

Earlier builds (before the lease fix) also had one A run per burst fail with "could not be handed
to the execution service"; none after it. A always ended 1,000/1,000 succeeded.

Reading: B's p95 fell from 68.1 s to 4–5 s, but not to 2 s. The admission wait of B's held
arrivals is small (p95 1.5–1.9 s in e1/f1); most of B's tail is after admission — the Temporal
dev server's start and first workflow task under load (B also saw `503 not_ready` start errors,
recovered by the dispatch reconciler, which is the 183 s maximum in f1).

## 1000 simultaneous wakes, tenant B one run per second

| run                                                                       | B n | B request→start p50/p95/max s | B queue→start p50/p95/max s | B held | follow-ups held | follow-ups all started s | exactly once                                                                                                                    |
| ------------------------------------------------------------------------- | --- | ----------------------------- | --------------------------- | ------ | --------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| w1                                                                        | 257 | 0.050 / 0.591 / 5.614         | 0.029 / 0.567 / 5.596       | 1      | 69              | 256.0                    | 1000 handoffs, 1000 children, 1000 wakes, 2000 implementing runs, mandates without exactly 2: 0, duplicated lifecycle events: 0 |
| w2 (ran while lint, typecheck, unit and DB tests ran on the same machine) | 317 | 0.052 / 5.237 / 11.586        | 0.028 / 5.217 / 11.560      | 24     | 374             | 310.0                    | same: 1000 / 1000 / 1000 / 2000, 0, 0                                                                                           |

W3 was not run (stopped at the lead's request).

## Stop drill

Not rerun in this slice (`scripts/stop-drill.ts` now restarts the API while paused and checks
that nothing is authorized afterwards and that a new start is refused with 409). The lead reruns it
with the benchmark.
