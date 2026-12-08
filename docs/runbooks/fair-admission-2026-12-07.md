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

## Follow-up (slice 15, batch 2): run starts on their own queue — R4 gate still open

**Status: the R4 gate remains open.** The change below is an experiment aimed at the
post-admission tail; it has **not** been measured at scale. This machine is shared with other
agents, so no 1,000-run, 1,000-wake or stop-drill numbers were taken (they would be invalid).
Only one small smoke run of `burst-bench.ts` was made to prove the script and the new
instrumentation work; it is not evidence for or against the gate.

What changed (ADR-0221 addendum):

- `agentRun` schedules `startRun` on `<queue>-start-activities-v1` (patch marker
  `start-run-queue-v1`; older histories replay unchanged — `crates/workflows/tests/start_queue_replay.rs`
  and the fixture `tests/fixtures/histories/agent-run-start-queue.json`). Same workflow ID and
  ambiguous-start handling as before.
- The Rust hosted worker polls the start queue (`StartActivities`); the TypeScript scripted-model
  host used by the tests and the benchmark keeps 8 activity slots in total: 7 on
  `<queue>-model-activities-v1` (`modelStep`) and 1 reserved on `<queue>-start-activities-v1`
  (`startRun`).
- `burst-bench.ts` now prints, for tenant B (all runs) and tenant A / follow-ups (sampled, ≤ 200),
  the stages `queued→admitted`, `admitted→Temporal execution started`, `Temporal started→start ack
recorded` (`run_dispatches.settled_at`), `Temporal started→first workflow task`, `first workflow
task→startRun scheduled`, `startRun scheduled→picked up`, `startRun picked up→RUN_STARTED`,
  `RUN_STARTED→startRun completed (committed)` and `admitted→RUN_STARTED`, with the queue each
  `startRun` was scheduled on, plus the start-queue backlog next to the model-queue backlog.

### Smoke run (tiny N, shared machine — shape only)

`BENCH_BURSTS=10 BENCH_PARKED= BENCH_DRILL=0 BENCH_B_QUIET=3 BENCH_MIN_FREE_GIB=3` (2026-12-08
04:11 UTC, debug builds, other agents active). The script ran to the end (exit 0). A: 10/10
succeeded, 0 held, 0 submit errors. B: n = 4, 0 held, request→start p50/p95 0.106/0.824 s.
Every sampled `startRun` (4 of B, 10 of A) was scheduled on
`<queue>-ledger-v1-start-activities-v1`. The start-queue backlog peaked at 0. The model calls in
flight peaked at 4 of 7.

| stage (s, p50 / p95)                       | B (n = 4)     | A (n = 10)    |
| ------------------------------------------ | ------------- | ------------- |
| queued→admitted                            | 0.000 / 0.000 | 0.000 / 0.000 |
| admitted→Temporal execution started        | 0.004 / 0.022 | 0.013 / 0.019 |
| Temporal started→start ack recorded        | 0.014 / 0.101 | 0.031 / 0.085 |
| Temporal started→first workflow task       | 0.010 / 0.213 | 0.261 / 0.467 |
| first workflow task→startRun scheduled     | 0.019 / 0.040 | 0.055 / 0.160 |
| startRun scheduled→picked up               | 0.007 / 0.492 | 0.080 / 0.443 |
| startRun picked up→RUN_STARTED             | 0.011 / 0.038 | 0.014 / 0.066 |
| RUN_STARTED→startRun completed (committed) | 0.008 / 0.011 | 0.008 / 0.019 |
| admitted→RUN_STARTED                       | 0.050 / 0.786 | 0.456 / 0.885 |

These samples are too small and the host was too busy to say anything about the gate.

### To close the gate (quiet host only)

Run on a machine with nothing else building or testing, Docker Desktop otherwise idle and
≥ 10 GiB free. Build once:

```sh
cargo build --locked --bin aicos-api --bin aicos-workflow-worker
pnpm --filter @aicos/backend-native build
export AICOS_API_BIN=$PWD/target/debug/aicos-api AICOS_WORKFLOW_WORKER_BIN=$PWD/target/debug/aicos-workflow-worker
```

1,000-run burst — run **three times in a row**; every run must pass:

```sh
BENCH_BURSTS=1000 BENCH_PARKED= BENCH_DRILL=0 \
  pnpm exec tsx --tsconfig scripts/pool-wait-baseline.tsconfig.json scripts/burst-bench.ts
```

1,000 simultaneous wakes — run **three times in a row**; every run must pass:

```sh
BENCH_BURSTS= BENCH_PARKED=1000 BENCH_DRILL=0 \
  pnpm exec tsx --tsconfig scripts/pool-wait-baseline.tsconfig.json scripts/burst-bench.ts
```

Pass: tenant B p95 ≤ 2 s on **both** original clocks (request→start = `agent_runs.created_at` →
`RUN_STARTED`; queue→start = `admission_requests.queued_at` → `RUN_STARTED`), A ends 1,000/1,000
and the wake case stays exactly once. For each run report held arrivals (A, B, follow-ups),
failed submissions (A submit errors, B errors), retries (`503 not_ready` starts recovered by the
reconciler), sample sizes (B n), A's drain rate (drained s and runs/s) and the new stage
breakdown, including that every `startRun` was scheduled on `<queue>-start-activities-v1`.

Stop drill at 10 / 100 / 1,000, including the API restart while paused (step 4a):

```sh
AICOS_API_BIN=$PWD/target/debug/aicos-api node --import tsx scripts/stop-drill.ts 10 100 1000
```

Pass: zero effects authorized at or after the pause commit, every one of company B's effects
authorized, A still paused after the restart with every post-restart effect and the new start
refused (409), and each replayed effect authorized once and then refused as a duplicate.
