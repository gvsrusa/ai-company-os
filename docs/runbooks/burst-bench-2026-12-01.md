# Competing bursts, parked waits and wake — 2026-12-01 (R4, 5a benchmark part)

Measurement only (no behaviour change, so no ADR). Harness: `scripts/burst-bench.ts`. Follows the
W1 pool baseline (`pool-wait-baseline-2026-11-30.md`, ADR-0196) and exercises the ADR-0201 handoff
and the ADR-0208 wake.

> **Machine caveat — laptop numbers.** Apple Silicon laptop (Apple M4 Max, 14 CPUs, 36 GiB,
> macOS / Darwin 27), Docker Desktop running PostgreSQL, Keycloak and the Temporal **dev server** on
> the same machine, **debug** Rust builds, another agent sharing the PostgreSQL instance and the
> CPU. Absolute numbers are not capacity or SLO statements; use them for shape (where the waits are,
> what scales how) and as a repeatable procedure. Every number below is copied from the script's
> output; nothing is extrapolated.

## Command

Infrastructure up (`pnpm infra:up`), packages built (`node build.mjs` in
`packages/backend-native`; `pnpm --filter @aicos/<pkg> build` for domain, contracts, database,
authz, agent-runtime, integrations, application-catalog), binaries built once:

```sh
CARGO_INCREMENTAL=0 cargo build --locked --bin aicos-api --bin aicos-workflow-worker
AICOS_API_BIN=$PWD/target/debug/aicos-api \
AICOS_WORKFLOW_WORKER_BIN=$PWD/target/debug/aicos-workflow-worker \
  pnpm exec tsx --tsconfig scripts/pool-wait-baseline.tsconfig.json scripts/burst-bench.ts \
  > burst.out 2> burst.err
```

Defaults (used for both runs below): `BENCH_BURSTS=10,100,1000`, `BENCH_PARKED=10,100,1000`,
`BENCH_DRILL=40`, `BENCH_MODEL_DELAY_MS=250`, `BENCH_B_INTERVAL_MS=1000`, `BENCH_B_QUIET=20`,
`BENCH_CONCURRENCY=16`, `BENCH_TIMEOUT_S=1200`. Wall time of run 2: about 21 minutes (14:21–14:42
UTC). The script skips the 1000 burst below 10 GiB free disk (18.5 GiB free in run 1, ~17 GiB in
run 2).

## What runs

Everything is real except the model and the implementing parents' outcome: a fresh database, the
Rust API (Keycloak tokens, `DATABASE_POOL_MAX=4`, background jobs off), Temporal, the Rust hosted
workflow worker (`AICOS_TEST_NATIVE_WORKFLOWS=true`) and the test harness's in-process TypeScript
activity host that serves the test-only `ScriptedModel` (one call per run, 250 ms, free).

- **Fixed capacity.** One Rust hosted worker with the Temporal Rust SDK default tuner (100
  workflow-task and 100 activity slots per queue, 8 DB connections) and one TypeScript activity
  host with **8 activity slots** on `<queue>-model-activities-v1`, which runs `startRun` and
  `modelStep` for every run. "Model calls in flight" counts `ScriptedModel.chat` calls in progress
  (sampled every 250 ms), i.e. used model-activity slots.
- **Tenants.** Tenant A (alice) bursts; tenant B (bob, another organization) submits one new task
  and run every second. Pickup = `agent_runs.created_at` (queued) → the run's `RUN_STARTED` event;
  first model = → `MODEL_REQUESTED`.
- **Parked objectives.** For M mandated tasks (mandate with `address_findings`), the implementing
  parent is started through a second API whose queue no worker serves and then marked published by
  SQL (artifact, `TOOL_SUCCEEDED`, pull request row), exactly as
  `tests/integration/run-mandate.api.test.ts` arranges it. `aicos-api settle-mandate-handoffs`
  (20 handoffs + 20 wakes per pass, run back to back like the drain loop) starts the review
  children. The Rust workflow worker is paused while the handoffs settle (the job claims wakes in
  the same pass, so a child finishing early would otherwise be woken before the set is parked — this
  happened in run 1), then resumed so every review ends with findings. Then nothing runs: that is
  the **parked** state. The wake burst is two concurrent settle loops (a duplicate deliverer) while
  B streams.
- **Drill (40 objectives + 40 plain runs).** A settle pass SIGKILLed 150 ms in (its claimed rows stay
  leased for 120 s); a plain 40-run burst submitted with idempotency keys while the API and the Rust
  worker are SIGKILLed 0.5 s into the handoff loop and restarted 3.4 s later, every run resubmitted
  once more with its key; then the wakes with a second killed pass, two concurrent loops and a second
  Rust-worker SIGKILL/restart. The in-process TS model-activity host is not killed.
- **Idle cost.** `ps -o cputime,rss` of each process at the start and end of a 30 s window.

## Results (run 2, 2026-12-01 14:21–14:42 UTC, verbatim script output)

### Configuration (as run)

- date: 2026-12-01T14:42:22.978Z
- machine: Darwin 27.0.0 arm64, 14 CPUs (Apple M4 Max), 36 GiB; Docker Desktop (Postgres, Keycloak, Temporal dev server)
- binaries: debug builds (target/debug/aicos-api, target/debug/aicos-workflow-worker)
- worker capacity (fixed): one Rust hosted workflow worker (Temporal Rust SDK default tuner: 100 workflow-task and 100 activity slots per queue, 8 DB connections) + one in-process TypeScript activity host for the scripted model: 8 activity slots on `<queue>-model-activities-v1` (startRun + modelStep)
- model: ScriptedModel, 250 ms per call, one call per run (final answer at once), free
- API: one Rust API process, DATABASE_POOL_MAX=4, background jobs off (the settle job is run explicitly as `aicos-api settle-mandate-handoffs`, 20 handoffs + 20 wakes per pass, DATABASE_POOL_MAX=2)
- client: ≤ 16 API requests in flight; tenant B submits one task+run every 1000 ms
- pickup = agent_runs.created_at (queued) → RUN_STARTED event; first model = → MODEL_REQUESTED

### 1. Cold start vs warm (tenant B, one run at a time)

Rust worker + TS activity host start (until the ledger queue has a poller): 557 ms

| run                | POST→202 ms | client: POST→RUN_STARTED seen ms | client: POST→MODEL_REQUESTED seen ms | db: queued→RUN_STARTED ms | db: queued→MODEL_REQUESTED ms | state     |
| ------------------ | ----------- | -------------------------------- | ------------------------------------ | ------------------------- | ----------------------------- | --------- |
| cold               | 129         | 317                              | 363                                  | 296                       | 338                           | succeeded |
| warm 0             | 38          | 81                               | 103                                  | 49                        | 76                            | succeeded |
| warm 1             | 37          | 59                               | 104                                  | 49                        | 80                            | succeeded |
| warm 2             | 46          | 92                               | 117                                  | 58                        | 87                            | succeeded |
| warm 3             | 32          | 55                               | 76                                   | 41                        | 65                            | succeeded |
| warm 4             | 40          | 65                               | 87                                   | 50                        | 78                            | succeeded |
| warm 5             | 47          | 90                               | 111                                  | 61                        | 85                            | succeeded |
| warm 6             | 25          | 47                               | 93                                   | 37                        | 66                            | succeeded |
| warm 7             | 44          | 66                               | 110                                  | 53                        | 82                            | succeeded |
| warm 8             | 31          | 52                               | 73                                   | 39                        | 65                            | succeeded |
| warm 9             | 29          | 50                               | 72                                   | 39                        | 60                            | succeeded |
| cold after restart | 31          | 119                              | 232                                  | 91                        | 221                           | succeeded |

Warm (10 runs) db pickup s: 10: 0.049 / 0.061 / 0.061; db first model s: 10: 0.076 / 0.087 / 0.087 (n: p50 / p95 / max)

### 2. Competing bursts (tenant A burst, tenant B steady stream)

B quiet baseline (20 runs, nothing else running): pickup s 20: 0.055 / 0.064 / 0.064; first model s 20: 0.084 / 0.092 / 0.097; states succeeded 20

| N (A runs) | A submitted / submit errors | A submit wall s | A drained s | A states       | A throughput runs/s (first queued → last ended) | A pickup s n: p50/p95/max      | B pickup s n: p50/p95/max    | B first model s               | B states      | model calls in flight max / mean (8 slots) | runs running max | queued max | model-queue backlog max |
| ---------- | --------------------------- | --------------- | ----------- | -------------- | ----------------------------------------------- | ------------------------------ | ---------------------------- | ----------------------------- | ------------- | ------------------------------------------ | ---------------- | ---------- | ----------------------- |
| 10         | 10 / 0                      | 0.2             | 1.2         | succeeded 10   | 9.5 (1.1 s)                                     | 10: 0.221 / 0.393 / 0.393      | 4: 0.062 / 0.327 / 0.327     | 4: 0.082 / 0.513 / 0.513      | succeeded 4   | 7 / 0.88                                   | 11               | 6          | 0                       |
| 100        | 100 / 0                     | 1.4             | 8.0         | succeeded 100  | 12.7 (7.9 s)                                    | 100: 2.908 / 6.452 / 6.677     | 10: 1.482 / 5.304 / 5.304    | 10: 1.720 / 5.603 / 5.603     | succeeded 10  | 7 / 2.73                                   | 25               | 97         | 0                       |
| 1000       | 1000 / 0                    | 16.5            | 281.5       | succeeded 1000 | 3.6 (281.4 s)                                   | 1000: 42.071 / 87.070 / 99.843 | 280: 0.058 / 68.107 / 99.442 | 280: 0.088 / 78.121 / 105.422 | succeeded 280 | 8 / 1.13                                   | 162              | 942        | 0                       |

- N=10 CPU during the burst: api 0 cpu-s (2%); worker 0 cpu-s (8%); node 0 cpu-s (6%); temporal mean 15% / max 15% (1 samples); postgres mean 4% / max 4% (1 samples)
- N=100 CPU during the burst: api 1 cpu-s (4%); worker 2 cpu-s (16%); node 1 cpu-s (8%); temporal mean 21% / max 45% (3 samples); postgres mean 7% / max 13% (3 samples)
- N=1000 CPU during the burst: api 9 cpu-s (3%); worker 31 cpu-s (11%); node 14 cpu-s (5%); temporal mean 21% / max 86% (58 samples); postgres mean 9% / max 48% (58 samples)

### 3. Parked waits and simultaneous wake

| M    | handoff settle, workflow worker paused: passes / claimed / s | review children states | children all ended s after worker resumed | parked / active runs / woken | Temporal running workflows on run queue while parked | while parked 30 s: model in flight max, running max, queued max, model calls | wake settle (2 concurrent loops): passes / claimed / s | follow-ups states | all follow-ups RUN_STARTED s | all follow-ups ended s | follow-up pickup s n: p50/p95/max | B pickup during wake n: p50/p95/max | model in flight max / mean | extra concurrent passes claimed | exactly once                                                                                                                                     |
| ---- | ------------------------------------------------------------ | ---------------------- | ----------------------------------------- | ---------------------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------ | ----------------- | ---------------------------- | ---------------------- | --------------------------------- | ----------------------------------- | -------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| 10   | 1 / 10 / 0.4                                                 | succeeded 10           | 1.4                                       | 10 / 0 / 0                   | 0                                                    | 0, 0, 0, 0                                                                   | 4 / 10 / 0.5                                           | succeeded 10      | 0.6                          | 1.3                    | 10: 0.065 / 0.137 / 0.137         | 4: 0.049 / 0.084 / 0.084            | 4 / 0.81                   | 0 + 0                           | 10 handoffs for 10 parents, 10 children, 10 wakes, 20 implementing runs, mandates without exactly 2: 0, duplicated lifecycle events: 0           |
| 100  | 1 / 100 / 2.6                                                | succeeded 100          | 6.9                                       | 100 / 0 / 0                  | 0                                                    | 0, 0, 0, 0                                                                   | 18 / 100 / 6.2                                         | succeeded 100     | 7.2                          | 8.3                    | 100: 0.567 / 3.731 / 4.517        | 11: 0.446 / 2.976 / 2.976           | 6 / 2.41                   | 0 + 0                           | 100 handoffs for 100 parents, 100 children, 100 wakes, 200 implementing runs, mandates without exactly 2: 0, duplicated lifecycle events: 0      |
| 1000 | 50 / 1000 / 48.0                                             | succeeded 1000         | 287.9                                     | 1000 / 0 / 0                 | 0                                                    | 0, 0, 0, 0                                                                   | 52 / 1000 / 114.7                                      | succeeded 1000    | 290.3                        | 291.3                  | 1000: 0.303 / 4.795 / 186.607     | 290: 0.046 / 5.434 / 11.145         | 7 / 1.51                   | 0 + 0                           | 1000 handoffs for 1000 parents, 1000 children, 1000 wakes, 2000 implementing runs, mandates without exactly 2: 0, duplicated lifecycle events: 0 |

### 4. Drill (killed settle pass, API + Rust worker SIGKILL and restart mid-burst)

```json
{
  "killedSettle1": {
    "killed": true,
    "output": ""
  },
  "killed": {
    "api": 50875,
    "worker": 56754,
    "modelInflightAtKill": 3
  },
  "restart": {
    "apiAndWorkerBackMs": 407,
    "downMs": 3433
  },
  "idempotentResubmitSameIds": true,
  "handoffLoop": {
    "passes": 78,
    "claimed": 68,
    "failed": [],
    "elapsedMs": 123664
  },
  "plainTerminal": true,
  "kidsTerminal": true,
  "plainStates": "succeeded 40",
  "plainFail": "",
  "kidStates": "succeeded 40",
  "kidFail": "",
  "tasksWithOtherThanOneRun": 0,
  "coldAfterRestart": {
    "label": "cold after restart",
    "id": "5d2af636-77ba-4242-8f39-1a86e28eecb6",
    "acceptMs": 31,
    "clientStartedMs": 119,
    "clientModelMs": 232,
    "dbStartedMs": 91,
    "dbModelMs": 221,
    "state": "succeeded"
  },
  "killedSettle2": {
    "killed": true,
    "output": ""
  },
  "wakeLoop": {
    "passes": 3,
    "claimed": 11,
    "failed": [],
    "elapsedMs": 3247
  },
  "followupsTerminal": true,
  "followupStates": "succeeded 40",
  "followupFail": "",
  "handoffs": {
    "started": 40
  },
  "wakes": {
    "started": 40
  },
  "once": {
    "handoffs": "40",
    "handoff_parents": "40",
    "review_children": "40",
    "wakes": "40",
    "implementing_runs": "80",
    "mandates_not_two": "0",
    "duplicated_lifecycle_events": "0"
  }
}
```

### 5. Idle cost (laptop numbers; 30 s window, CPU% = cputime delta / wall)

| state                        | process                               | CPU % | RSS MB | model calls in window |
| ---------------------------- | ------------------------------------- | ----- | ------ | --------------------- |
| idle, nothing parked         | Rust API                              | 0.00  | 48     | 0                     |
| idle, nothing parked         | Rust workflow worker                  | 0.00  | 47     | 0                     |
| idle, nothing parked         | node harness + TS model-activity host | 0.67  | 199    | 0                     |
| idle, 10 objectives parked   | Rust API                              | 0.00  | 56     | 0                     |
| idle, 10 objectives parked   | Rust workflow worker                  | 0.00  | 49     | 0                     |
| idle, 10 objectives parked   | node harness + TS model-activity host | 1.47  | 335    | 0                     |
| idle, 100 objectives parked  | Rust API                              | 0.00  | 56     | 0                     |
| idle, 100 objectives parked  | Rust workflow worker                  | 0.00  | 51     | 0                     |
| idle, 100 objectives parked  | node harness + TS model-activity host | 1.40  | 335    | 0                     |
| idle, 1000 objectives parked | Rust API                              | 0.00  | 56     | 0                     |
| idle, 1000 objectives parked | Rust workflow worker                  | 0.03  | 71     | 0                     |
| idle, 1000 objectives parked | node harness + TS model-activity host | 1.67  | 210    | 0                     |

## Run 1 (14:00–14:18 UTC, same command, before the worker pause and CPU sampling were added)

Bursts, verbatim (a repeat for variance):

| N (A runs) | A submitted / submit errors | A submit wall s | A drained s | A states       | A throughput runs/s (first queued → last ended) | A pickup s n: p50/p95/max        | B pickup s n: p50/p95/max      | B first model s                | B states      | model calls in flight max / mean (8 slots) | runs running max | queued max | model-queue backlog max |
| ---------- | --------------------------- | --------------- | ----------- | -------------- | ----------------------------------------------- | -------------------------------- | ------------------------------ | ------------------------------ | ------------- | ------------------------------------------ | ---------------- | ---------- | ----------------------- |
| 10         | 10 / 0                      | 0.2             | 1.7         | succeeded 10   | 6.2 (1.6 s)                                     | 10: 0.301 / 0.544 / 0.544        | 4: 0.093 / 0.379 / 0.379       | 4: 0.125 / 0.878 / 0.878       | succeeded 4   | 5 / 0.81                                   | 11               | 9          | 0                       |
| 100        | 100 / 0                     | 2.7             | 12.2        | succeeded 100  | 8.3 (12.1 s)                                    | 100: 5.546 / 9.725 / 10.438      | 15: 1.857 / 7.404 / 7.404      | 15: 3.313 / 8.615 / 8.615      | succeeded 15  | 6 / 1.87                                   | 22               | 100        | 0                       |
| 1000       | 1000 / 0                    | 35.8            | 324.2       | succeeded 1000 | 3.1 (324.1 s)                                   | 1000: 78.972 / 145.549 / 152.946 | 291: 1.310 / 111.447 / 150.635 | 291: 2.530 / 113.557 / 152.917 | succeeded 291 | 8 / 0.98                                   | 51               | 946        | 0                       |

Run 1's parked rows for M = 100 and 1000 are **not valid** parked measurements: with the worker
running during the handoff loop, 86 of 100 and 982 of 1000 parents had already been woken when the
last handoff settled (parked 14 / 18). That is why run 2 pauses the worker during the handoff
loop. Run 1's exactly-once counts matched run 2 (one handoff, one child, one wake and two
implementing runs per mandate at M = 10, 100, 1000; drill 40 / 40 / 40 / 80).

## Reading the numbers

- **Cold vs warm.** First run after the worker starts: 296 ms queued → `RUN_STARTED`, 338 ms to the
  first model request (run 1: 252 / 303 ms). Warm, one at a time: p50 49 ms / p95 61 ms to start,
  76 / 87 ms to the first model call. First run after a SIGKILL + restart of the API and worker:
  91 / 221 ms. Worker process start until the ledger queue has a poller: 557 ms.
- **No fairness at the queue.** All tenants' runs share one Temporal task queue and one slot pool.
  B's quiet p95 pickup is 0.064 s; while A bursts it is 0.327 s at N = 10, 5.304 s at N = 100 and
  **68.1 s at N = 1000** (max 99.4 s; run 1: p95 111.4 s, max 150.6 s). At N = 1000 B's p50 stayed
  low (0.058 s; run 1 1.310 s) while its p95 was 68 s: most of B's runs were picked up at once and a
  minority waited behind A's backlog. The harness does not record which part of the burst each B
  run fell in, so the ordering cause (Temporal task matching) is not established. Tenant quotas on
  fan-out and active work (5a) are not implemented; this is the measured case for them.
- **Throughput falls with depth; the model slots are not the limit.** A's throughput was 9.5 / 12.7 /
  3.6 runs/s at N = 10 / 100 / 1000 (run 1: 6.2 / 8.3 / 3.1) while model calls in flight averaged
  0.88–2.73 of 8 slots (a 250 ms model on 8 slots allows ~32 runs/s), and no process was saturated
  during the 1000 burst (Rust worker 11 % of one core, API 3 %, node 5 %, Temporal container mean
  21 % / max 86 %, PostgreSQL mean 9 % / max 48 %). Sampling `pg_stat_activity` during run 1's
  1000-objective phase showed no long-running statements. **Bottleneck found, not yet attributed:**
  per-run dispatch slows as the number of open workflows grows (1000 workflows started at once, on
  the debug worker and the Temporal dev server). Candidates are workflow-task scheduling on the dev
  server and the per-run activity round trips; it needs a profile against production-like Temporal
  before choosing a fix, so no code was changed.
- **The settle job paces wakes at 1000.** It claims 20 handoffs and 20 wakes per pass and starts each
  child or follow-up one after another: 1000 handoffs took 50 passes / 48.0 s (worker paused) and
  1000 wakes 52 passes / 114.7 s with two loops. All 1000 follow-ups had started 290.3 s after the
  first wake pass — run dispatch throughput again, not the job. The pacing also shields B: B's pickup
  during the 1000-wake burst was p95 5.4 s (max 11.1 s) against 68.1 s during the unthrottled
  1000-run burst.
- **Parked waits hold no execution capacity.** With 10, 100 and 1000 objectives parked: 0 runs queued
  or running, 0 model calls in flight, 0 model calls made in 30 s, 0 running workflows on the run
  queue in Temporal (visibility count), and the Rust worker at 0.00–0.03 % CPU and 49–71 MB RSS,
  as with nothing parked (0.00 %, 47 MB). The Rust API stayed at 0.00 % and 48–56 MB. The parked
  state is rows (`run_handoffs` ended, no `run_wakes` yet), not sleeping workflows. (The node row is
  the harness itself — sampler, B client and TS activity host — so its 0.7–1.7 % is not platform
  idle cost.)
- **Exactly once.** Across M = 10 / 100 / 1000 and the drill: one handoff, one review child and one
  wake per parent, exactly two implementing runs per mandate, no duplicated `RUN_STARTED` /
  `RUN_COMPLETED` / `RUN_FAILED` events. Two extra concurrent passes after each wake burst claimed
  0 + 0. After a SIGKILLed settle pass, a later pass settled its claimed handoffs once the 120 s claim
  lease ran out (handoff loop 123.7 s, 78 passes). After the API + worker SIGKILL, all 40 plain runs,
  40 review children and 40 follow-ups succeeded; resubmitting with the same idempotency key
  returned the same run ids; no task had other than one run.
- **Errors.** No failed runs, no settle failures and no submit errors in either run; the worker's
  stderr had no ERROR lines (only the SDK's "No workflows registered" warnings for activity-only
  queues).

## Not measured, and why

- **Offline pools** (named in R4): this harness has no private-pool profile; pool waits were measured
  in the 2026-11-30 baseline and were not repeated under a burst.
- **Model-queue backlog**: `describeTaskQueue(reportStats)` returned 0 throughout on the Temporal dev
  server even with hundreds of runs queued — treat that column as not measured.
- **Rust hosted activity slot occupancy** (100 configured): not instrumented; only the 8 TS
  model-activity slots are counted.
- **Storage cost and dependency/provider throttling**: not captured (free scripted model, no provider;
  database and Temporal storage growth not recorded).
- **Human and tool waits** (5a: "release of execution capacity during human waits"): only review
  (child) waits wake work today (ADR-0208); there is no durable human or tool wait to park, so they
  were not measured.
- **Restart on another worker host, real provider latency, release builds, production Temporal**:
  out of scope for a laptop run.
- **Latency and cost targets** (R4: set before comparing runtime providers) are not set here.
