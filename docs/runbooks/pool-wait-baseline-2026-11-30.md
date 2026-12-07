# Private pool wait baseline — 2026-11-30 (ADR-0196, W1 / 1d baseline)

Baseline of where private pool jobs spend their time **before any scheduling change** (W2 decides
whether polling stays). Numbers are read back from the durable phase records (`pool_job_phases`,
migration 0179) of each profile's runs, plus the API's `/metrics` after all profiles.

> **Machine caveat.** Local developer laptop (Apple M4 Max, 14 CPUs, 36 GiB, macOS), Docker
> PostgreSQL/Keycloak/Temporal on the same machine, debug Rust builds, one tenant. This is **not**
> production and not a capacity statement: absolute numbers will differ on real hardware and
> networks. Only 10 runs per profile; p95 of 10 samples is the 10th value. Use the run for the
> shape of the waits (which phase dominates) and as a repeatable procedure, not as SLO targets.
> The script prints UTC dates; both runs were made on 2026-11-30 local time.

## Command

Infrastructure up (`pnpm infra:up`, Temporal running), packages built
(`pnpm turbo run build --filter='./packages/*'`):

```sh
# TypeScript platform worker (the test harness default)
pnpm exec tsx --tsconfig scripts/pool-wait-baseline.tsconfig.json scripts/pool-wait-baseline.ts

# Rust workflow worker (crates/workflows, the hosted activity in activities/pool_job.rs)
AICOS_TEST_NATIVE_WORKFLOWS=true \
  pnpm exec tsx --tsconfig scripts/pool-wait-baseline.tsconfig.json scripts/pool-wait-baseline.ts
```

Defaults: `POOL_BASELINE_JOBS=10`, `POOL_PICKUP_SECONDS=5`, `POOL_FAST_WORKERS=2`,
`POOL_SLOW_WORKERS=1`, `POOL_SLOW_MS=2000`.

## Workload

Each profile submits 10 runs at once to its own pool of one company (fixed capacity: the same
platform worker and its activity slots, the same pool protocol). Each run makes exactly one
`model_step` pool job; the pool workers are plain HTTP clients of the pool protocol in the script
that return a scripted model answer, so the numbers measure the platform's waiting, not a model.

- **fast**: 2 workers lease (long-poll `waitSeconds: 2`) and answer at once.
- **slow**: 1 worker holds each job 2 s (one renewal at 1 s) before answering.
- **unavailable**: the pool heartbeats once, so runs are admitted, and then never leases. (A pool
  not seen recently is refused at admission with 503 `pool_offline` and queues no job; that case
  occupies no slot and is not part of this profile.)

Definitions (all platform clock): **pickup wait** = `leased`/`pickup_timeout` duration (queued, or
last lease ran out, until leased or timed out); **lease held** = lease start until answered;
**observation lag** = job finished until the hosted activity's poll noticed; **slot occupancy** =
`queued` until `observed`/`pickup_timeout` (the time one hosted activity slot waited on the job);
**polls** = poll transactions recorded on `observed` phases (pickup-timeout waits are not counted).

## Run 1 — TypeScript platform worker

Output, verbatim:

````
## Configuration

- date: 2026-12-01T05:12:23.631Z
- machine: Darwin 27.0.0 arm64, 14 CPUs (Apple M4 Max), 36 GiB
- platform worker: TypeScript worker (8 per task queue)
- runs per profile: 10, submitted at once; one model_step pool job per run
- pickup timeout: 5 s; hosted activity poll interval: 500 ms
- fast: 2 worker(s), answer at once; slow: 1 worker(s), hold 2000 ms (one renewal); unavailable: no worker leases
- lease long-poll: waitSeconds 2 (API polls the database every 500 ms)

## Results (seconds; p50 / p95 / max over phases with a duration)

| profile | runs | run states | wall s | pickup wait n, p50/p95/max | lease held n, p50/p95/max | observation lag n, p50/p95/max | slot occupancy per job p50/p95/max | slot-seconds | polls |
|---|---|---|---|---|---|---|---|---|---|
| fast | 10 | succeeded 10 | 2.0 | 10: 0.327 / 0.345 / 0.345 | 10: 0.005 / 0.024 / 0.024 | 10: 0.168 / 0.194 / 0.194 | 0.512 / 0.515 / 0.515 | 5.1 | 20 |
| slow | 10 | succeeded 5, failed 5 | 11.6 | 10: 4.257 / 5.112 / 5.112 | 5: 2.012 / 2.022 / 2.022 | 5: 0.287 / 0.356 / 0.356 | 5.108 / 6.623 / 6.623 | 51.5 | 56 |
| unavailable | 10 | failed 10 | 10.9 | 10: 5.127 / 5.158 / 5.158 | 0: - / - / - | 0: - / - / - | 5.127 / 5.159 / 5.159 | 51.3 | 0 |

## Phase counts

- fast: queued 10, leased 10, completed 10, observed 10
- slow: queued 10, leased 5, renewed 5, completed 5, observed 5, pickup_timeout:no_worker 5, cancelled 5
- unavailable: queued 10, pickup_timeout:no_worker 10, cancelled 10

## /metrics (aicos_pool_*), after all profiles

```
aicos_pool_metrics_up 1
aicos_pool_job_pickup_wait_seconds_sum{kind="model_step"} 17.821
aicos_pool_job_pickup_wait_seconds_count{kind="model_step"} 15
aicos_pool_job_lease_held_seconds_sum{kind="model_step",outcome="completed"} 10.151
aicos_pool_job_lease_held_seconds_count{kind="model_step",outcome="completed"} 15
aicos_pool_job_completion_observation_lag_seconds_sum{kind="model_step"} 3.134
aicos_pool_job_completion_observation_lag_seconds_count{kind="model_step"} 15
aicos_pool_job_pickup_timeouts_total{reason="no_worker"} 15
aicos_pool_job_renewals_total{kind="model_step"} 5
aicos_pool_job_wait_polls_total{kind="model_step"} 76
aicos_pool_activity_slots_waiting{state="queued"} 0
aicos_pool_activity_slots_waiting{state="leased"} 0
aicos_pool_activity_slots_waiting{state="unobserved"} 0
```
````

## Run 2 — Rust workflow worker (`AICOS_TEST_NATIVE_WORKFLOWS=true`)

Output, verbatim:

````
## Configuration

- date: 2026-12-01T05:12:54.084Z
- machine: Darwin 27.0.0 arm64, 14 CPUs (Apple M4 Max), 36 GiB
- platform worker: Rust workflow worker (Rust workflow worker defaults)
- runs per profile: 10, submitted at once; one model_step pool job per run
- pickup timeout: 5 s; hosted activity poll interval: 500 ms
- fast: 2 worker(s), answer at once; slow: 1 worker(s), hold 2000 ms (one renewal); unavailable: no worker leases
- lease long-poll: waitSeconds 2 (API polls the database every 500 ms)

## Results (seconds; p50 / p95 / max over phases with a duration)

| profile | runs | run states | wall s | pickup wait n, p50/p95/max | lease held n, p50/p95/max | observation lag n, p50/p95/max | slot occupancy per job p50/p95/max | slot-seconds | polls |
|---|---|---|---|---|---|---|---|---|---|
| fast | 10 | succeeded 10 | 1.7 | 10: 0.409 / 0.472 / 0.472 | 10: 0.004 / 0.007 / 0.007 | 10: 0.098 / 0.479 / 0.479 | 0.511 / 0.542 / 0.542 | 5.1 | 20 |
| slow | 10 | succeeded 3, failed 7 | 7.2 | 10: 5.075 / 5.091 / 5.091 | 3: 2.016 / 2.161 / 2.161 | 3: 0.346 / 0.356 / 0.356 | 5.076 / 6.606 / 6.606 | 49.3 | 30 |
| unavailable | 10 | failed 10 | 6.2 | 10: 5.085 / 5.116 / 5.116 | 0: - / - / - | 0: - / - / - | 5.085 / 5.116 / 5.116 | 50.9 | 0 |

## Phase counts

- fast: queued 10, leased 10, completed 10, observed 10
- slow: queued 10, leased 3, renewed 3, completed 3, observed 3, pickup_timeout:no_worker 7, cancelled 7
- unavailable: queued 10, pickup_timeout:no_worker 10, cancelled 10

## /metrics (aicos_pool_*), after all profiles

```
aicos_pool_metrics_up 1
aicos_pool_job_pickup_wait_seconds_sum{kind="model_step"} 10.285
aicos_pool_job_pickup_wait_seconds_count{kind="model_step"} 13
aicos_pool_job_lease_held_seconds_sum{kind="model_step",outcome="completed"} 6.242
aicos_pool_job_lease_held_seconds_count{kind="model_step",outcome="completed"} 13
aicos_pool_job_completion_observation_lag_seconds_sum{kind="model_step"} 2.354
aicos_pool_job_completion_observation_lag_seconds_count{kind="model_step"} 13
aicos_pool_job_pickup_timeouts_total{reason="no_worker"} 17
aicos_pool_job_renewals_total{kind="model_step"} 3
aicos_pool_job_wait_polls_total{kind="model_step"} 50
aicos_pool_activity_slots_waiting{state="queued"} 0
aicos_pool_activity_slots_waiting{state="leased"} 0
aicos_pool_activity_slots_waiting{state="unobserved"} 0
```
````

## Reading

- **fast**: a hosted slot is held ~0.5 s per job (p50 0.511–0.512 s). Most of it is pickup wait
  (p50 0.327 s TS, 0.409 s Rust; bounded by the API's 500 ms database poll inside the worker's
  long-poll) plus observation lag (p50 0.168 s TS, 0.098 s Rust; bounded by the hosted activity's
  500 ms poll, max 0.479 s). Lease time is negligible because the answer is immediate.
- **slow** (one worker, 2 s per job, 10 jobs at once): pickup wait dominates and reaches the 5 s
  pickup timeout, so 5 (TS) and 7 (Rust) of 10 jobs failed `pool_offline` after their slots
  waited the full timeout. The difference between the runs comes from how quickly the single
  worker drained the queue; with 10 samples it is not significant.
- **unavailable**: every job holds a slot for the full pickup timeout (~5.1 s) and makes no
  progress: 10 jobs ≈ 51 slot-seconds, about the same as the slow profile.
- Observation lag stays below the 500 ms poll interval in every profile; at this scale polling
  costs 2 poll transactions per fast job. Whether pending jobs should stop occupying hosted
  activity slots (W2) depends on the pickup-wait share, not on observation lag.
- Not measured here: incompatible-release pass-over (`pickup_timeout:passed_over`; recorded and
  exported, but no outdated worker in this workload), lease expiry under load, many tenants, and
  10/100/1,000-agent bursts (R4).
