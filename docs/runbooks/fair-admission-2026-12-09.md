# Fair admission under a burst and a wake — 2026-12-09 (ADR-0221, R4 rerun)

> **R4 gate remains open.** At default capacity 32 with headroom 4, release builds with 8 independent
> `startRun` slots reduced tenant B’s scheduled→picked up p95 from 7.579 s to 0.129 s during
> the burst and from 7.866 s to 0.130 s during the wake. The 1,000-run burst passed once
> (request→start p95 1.212 s, queue→start p95 1.191 s). During 1,000 simultaneous wakes,
> request→start p95 fell from the debug baseline of 8.640 s to 3.663 s at capacity 32 and
> 2.199 s at capacity 12 (max 3.487 s). The stop drill passed at 10, 100 and 1,000 runs
> (`ok: true`, 0 effects authorized at or after pause commit). The wake still exceeded 2.0 s.
> Qualification requires three consecutive passes of each scenario on both clocks.

## Debug baseline — 1 `startRun` slot

> **R4 gate not met on debug builds.** In the burst, 1,000/1,000 runs succeeded with
> 0 submission errors. During the wake, 1,000/1,000 follow-ups succeeded with 0 duplicate
> lifecycle events. Tenant B request→start p95 improved from the 68.1 s unthrottled baseline
> to 8.473 s during the burst and 8.640 s during the wake. Both scenarios exceeded the 2.0 s
> p95 limit on both clocks. This quiet-host measurement covers one run of each scenario.
> Qualification requires three consecutive passing runs of each.

### Configuration

`bench-burst.log` and `bench-wake.log` record separate runs of `scripts/burst-bench.ts` on
an Apple M4 Max (14 CPUs, 36 GiB, Darwin arm64) with local Docker Postgres, Keycloak and
Temporal. Both used `target/debug/aicos-api` and `target/debug/aicos-workflow-worker`.
Admission capacity was 32 with 4 slots of headroom and a 250 ms scheduler interval. The
scripted model made one 250 ms call per run. The TypeScript activity host had 7 model slots
and 1 reserved start slot. Tenant B submitted one task and run per second.

Both clocks end at `RUN_STARTED`. Request→start begins at `agent_runs.created_at` and
queue→start at `admission_requests.queued_at`. A held arrival waited past its first admission
decision. See the [previous R4 runbook](fair-admission-2026-12-07.md) for the commands and baseline.

### 1000-run burst (tenant A), tenant B one run per second

A submitted 1,000 runs in 8,819 ms and drained in 161,918 ms. Throughput was **6.2 runs/s**
over 161.8 s from first queued to last ended. Admission held 925 A arrivals and 25 B arrivals.
All 148 B runs succeeded.

| Clock                           | n    | p50 s  | p95 s   | max s   |
| ------------------------------- | ---- | ------ | ------- | ------- |
| A request→start                 | 1000 | 52.164 | 134.123 | 147.723 |
| B request→start                 | 148  | 1.160  | 8.473   | 14.652  |
| B queue→start                   | 148  | 1.130  | 8.447   | 14.629  |
| B held arrivals, queue→admitted | 25   | 0.396  | 4.392   | 8.032   |
| B request→first model           | 148  | 1.851  | 9.248   | 15.300  |

Model calls in flight peaked at 6 (mean 1.75). At peak, 19 runs were running and 943 were
queued. The observed model-queue and start-queue backlogs both peaked at 0.

### 1000 simultaneous wakes, tenant B one run per second

With the workflow worker paused, 50 settle passes claimed 1,000 handoffs in 37.7 s.
All 1,000 review children succeeded within 271.5 s of resuming the worker. Two concurrent
wake loops claimed 1,000 wakes in 54 passes over 69.7 s. All follow-ups started by 140.1 s
and ended by 140.8 s. Admission held 581 follow-ups and 22 B arrivals. Model calls in
flight peaked at 6 (mean 2.11).

| Clock                   | n    | p50 s  | p95 s  | max s  |
| ----------------------- | ---- | ------ | ------ | ------ |
| Follow-up request→start | 1000 | 17.734 | 66.720 | 75.814 |
| B request→start         | 141  | 0.897  | 8.640  | 10.194 |
| B queue→start           | 141  | 0.866  | 8.616  | 10.162 |

The exactly-once check counted 1,000 handoffs for 1,000 parents, 1,000 children, 1,000
wakes and 2,000 implementing runs. **0 mandates** had a count other than two implementing
runs and **0 lifecycle events** were duplicated. The two extra concurrent passes each
claimed 0.

### Admission and start stages

Every sampled `startRun` used `<queue>-ledger-v1-start-activities-v1`. Each cell gives
p50 / p95 / max in seconds. For tenant B, the longest component at p95 was the wait from
`startRun` scheduling to pickup in both scenarios.

| Stage                                      | Burst B (148)          | Burst A (200 sampled)      | Wake B (141)           | Follow-ups (200 sampled) |
| ------------------------------------------ | ---------------------- | -------------------------- | ---------------------- | ------------------------ |
| queued→admitted                            | 0.000 / 0.603 / 8.032  | 49.387 / 133.140 / 141.473 | 0.000 / 1.088 / 3.340  | 15.911 / 64.724 / 67.355 |
| admitted→Temporal execution started        | 0.008 / 0.061 / 0.245  | 0.009 / 0.037 / 0.129      | 0.009 / 0.108 / 0.196  | 0.008 / 0.026 / 0.130    |
| Temporal started→start ack recorded        | 0.057 / 0.730 / 7.531  | 0.050 / 0.210 / 0.795      | 0.052 / 0.642 / 1.202  | 0.044 / 0.096 / 0.891    |
| Temporal started→first workflow task       | 0.124 / 2.346 / 8.789  | 0.142 / 0.578 / 9.046      | 0.116 / 0.949 / 2.603  | 0.103 / 0.284 / 2.850    |
| first workflow task→startRun scheduled     | 0.056 / 0.684 / 2.180  | 0.062 / 0.160 / 2.483      | 0.059 / 0.725 / 3.145  | 0.060 / 0.183 / 0.741    |
| startRun scheduled→picked up               | 0.562 / 7.579 / 12.328 | 0.410 / 6.904 / 13.090     | 0.457 / 7.866 / 9.884  | 0.259 / 7.598 / 10.567   |
| startRun picked up→RUN_STARTED             | 0.035 / 0.085 / 0.190  | 0.040 / 0.095 / 2.862      | 0.036 / 0.235 / 0.800  | 0.037 / 0.081 / 0.886    |
| RUN_STARTED→startRun completed (committed) | 0.007 / 0.011 / 0.031  | 0.009 / 0.012 / 0.024      | 0.007 / 0.011 / 0.015  | 0.008 / 0.011 / 0.022    |
| admitted→RUN_STARTED                       | 1.016 / 8.335 / 14.629 | 0.740 / 7.655 / 13.453     | 0.735 / 8.327 / 10.162 | 0.524 / 8.131 / 10.782   |

### Idle cost

Each 30 s window recorded 0 model calls. With 1,000 objectives parked, active runs,
woken objectives and Temporal running workflows on the run queue were all 0. During
that window, model calls in flight, running runs and queued runs all peaked at 0.

| 30 s window                  | Process                               | CPU % | RSS MB |
| ---------------------------- | ------------------------------------- | ----- | ------ |
| Burst, nothing parked        | Rust API                              | 0.47  | 58     |
| Burst, nothing parked        | Rust workflow worker                  | 0.00  | 46     |
| Burst, nothing parked        | node harness + TS model-activity host | 0.10  | 267    |
| Wake, nothing parked         | Rust API                              | 0.43  | 59     |
| Wake, nothing parked         | Rust workflow worker                  | 0.00  | 46     |
| Wake, nothing parked         | node harness + TS model-activity host | 0.43  | 231    |
| Wake, 1000 objectives parked | Rust API                              | 0.43  | 64     |
| Wake, 1000 objectives parked | Rust workflow worker                  | 0.30  | 52     |
| Wake, 1000 objectives parked | node harness + TS model-activity host | 2.17  | 235    |

## 2026-12-09 — Release builds with 8 independent `startRun` slots

These runs used `target/release/aicos-api`, `target/release/aicos-workflow-worker` and a fresh
`temporal.db`. The TypeScript activity host had 8 independent start slots and 7 model slots.
Headroom was 4 at both capacities. Each column below represents one run of the named scenario.

### 1,000-run burst

Source logs: `r4-release-burst-32.log` and `r4-release-burst-12-1.log`. Latency rows give
the sample count followed by p50 / p95 / max in seconds.

| Measurement                                       | Capacity 32                     | Capacity 12                      |
| ------------------------------------------------- | ------------------------------- | -------------------------------- |
| A submitted / submission errors                   | 1000 / 0                        | 1000 / 0                         |
| A submit wall time (s)                            | 4.8                             | 4.7                              |
| A drained (s)                                     | 281.4                           | 168.3                            |
| A terminal states                                 | succeeded 1000                  | succeeded 1000                   |
| A throughput (runs/s, first queued to last ended) | 3.6 (281.4 s)                   | 6.0 (168.0 s)                    |
| A request→start                                   | 1000: 47.146 / 96.909 / 256.258 | 1000: 57.332 / 149.187 / 162.812 |
| A held arrivals                                   | 955                             | 963                              |
| B request→start                                   | 276: 0.056 / 1.212 / 8.839      | 168: 0.137 / 2.190 / 4.402       |
| B queue→start                                     | 276: 0.029 / 1.191 / 8.822      | 168: 0.118 / 2.141 / 4.384       |
| B held arrivals                                   | 7                               | 13                               |
| B held queue→admitted                             | 7: 0.404 / 0.921 / 0.921        | 13: 1.303 / 1.553 / 1.553        |
| B request→first model                             | 276: 0.096 / 2.313 / 10.142     | 168: 0.369 / 4.191 / 5.569       |
| B terminal states                                 | succeeded 276                   | succeeded 168                    |
| Model calls in flight, max / mean                 | 6 / 1.13                        | 7 / 1.71                         |
| Running runs, max                                 | 23                              | 11                               |
| Queued runs, max                                  | 962                             | 963                              |
| Model-queue backlog, max                          | 2                               | 0                                |
| Start-queue backlog, max                          | 0                               | 0                                |

### 1,000 simultaneous wakes

Source logs: `r4-release-wake-32.log` and `r4-release-wake-12-1.log`. Latency rows use the same
sample count and percentile order as the burst.

| Measurement                                              | Capacity 32                    | Capacity 12                      |
| -------------------------------------------------------- | ------------------------------ | -------------------------------- |
| Handoff settle with worker paused (passes / claimed / s) | 50 / 1000 / 30.0               | 50 / 1000 / 30.4                 |
| Review child states                                      | succeeded 1000                 | succeeded 1000                   |
| All children ended after worker resumed (s)              | 282.8                          | 156.2                            |
| Parked objectives / active runs / woken objectives       | 1000 / 0 / 0                   | 1000 / 0 / 0                     |
| Temporal running workflows while parked                  | 0                              | 0                                |
| Wake settle, two concurrent loops (passes / claimed / s) | 52 / 1000 / 81.5               | 51 / 1000 / 54.1                 |
| Follow-up states                                         | succeeded 1000                 | succeeded 1000                   |
| All follow-ups started (s)                               | 242.8                          | 163.1                            |
| All follow-ups ended (s)                                 | 286.3                          | 164.0                            |
| Follow-up request→start                                  | 1000: 0.552 / 37.845 / 195.660 | 1000: 38.571 / 105.351 / 109.605 |
| B request→start                                          | 283: 0.052 / 3.663 / 19.684    | 166: 0.135 / 2.199 / 3.487       |
| B queue→start                                            | 283: 0.028 / 3.636 / 19.648    | 166: 0.116 / 2.179 / 3.469       |
| B held arrivals                                          | 21                             | 19                               |
| Follow-ups held                                          | 376                            | 728                              |
| Model calls in flight, max / mean                        | 6 / 1.30                       | 7 / 1.96                         |
| Claims in extra concurrent passes                        | 0 + 0                          | 0 + 0                            |

At both capacities the exactly-once check counted 1,000 handoffs for 1,000 parents, 1,000
children, 1,000 wakes and 2,000 implementing runs. Every mandate had exactly two implementing
runs, with 0 duplicate lifecycle events.

### Admission and start stages

Each cell gives p50 / p95 / max in seconds. All sampled histories used
`<queue>-ledger-v1-start-activities-v1`.

#### Capacity 32, headroom 4

| Stage                                      | Burst B (276)         | Burst A, sampled (200)     | Wake B (283)           | Follow-ups, sampled (200) |
| ------------------------------------------ | --------------------- | -------------------------- | ---------------------- | ------------------------- |
| queued→admitted                            | 0.000 / 0.000 / 0.921 | 46.539 / 100.065 / 103.554 | 0.000 / 0.385 / 4.968  | 0.000 / 37.087 / 39.133   |
| admitted→Temporal execution started        | 0.003 / 0.014 / 0.172 | 0.006 / 0.020 / 0.124      | 0.003 / 0.017 / 0.226  | 0.006 / 0.015 / 0.056     |
| Temporal started→start ack recorded        | 0.006 / 0.121 / 2.651 | 0.076 / 0.132 / 6.717      | 0.006 / 0.578 / 2.723  | 0.072 / 0.110 / 0.881     |
| Temporal started→first workflow task       | 0.006 / 0.794 / 8.562 | 0.220 / 0.757 / 6.733      | 0.006 / 1.257 / 5.622  | 0.157 / 0.707 / 3.673     |
| first workflow task→startRun scheduled     | 0.010 / 0.113 / 0.854 | 0.081 / 0.137 / 0.870      | 0.009 / 0.117 / 16.152 | 0.080 / 0.140 / 1.054     |
| startRun scheduled→picked up               | 0.006 / 0.129 / 0.665 | 0.105 / 0.159 / 2.176      | 0.006 / 0.130 / 4.843  | 0.091 / 0.154 / 5.275     |
| startRun picked up→RUN_STARTED             | 0.006 / 0.104 / 0.576 | 0.077 / 0.121 / 0.921      | 0.006 / 0.106 / 0.872  | 0.069 / 0.106 / 0.752     |
| RUN_STARTED→startRun completed (committed) | 0.007 / 0.010 / 0.015 | 0.007 / 0.010 / 0.016      | 0.007 / 0.009 / 0.036  | 0.009 / 0.012 / 0.031     |
| admitted→RUN_STARTED                       | 0.029 / 1.191 / 8.822 | 0.497 / 1.057 / 6.902      | 0.028 / 3.155 / 19.648 | 0.422 / 1.089 / 6.969     |

#### Capacity 12, headroom 4

| Stage                                      | Burst B (168)         | Burst A, sampled (200)     | Wake B (166)          | Follow-ups, sampled (200)  |
| ------------------------------------------ | --------------------- | -------------------------- | --------------------- | -------------------------- |
| queued→admitted                            | 0.000 / 1.024 / 1.553 | 54.695 / 146.504 / 162.587 | 0.000 / 1.606 / 2.751 | 38.909 / 100.789 / 109.396 |
| admitted→Temporal execution started        | 0.005 / 0.054 / 0.454 | 0.005 / 0.016 / 0.113      | 0.005 / 0.037 / 0.110 | 0.005 / 0.014 / 0.088      |
| Temporal started→start ack recorded        | 0.013 / 0.369 / 3.233 | 0.008 / 0.062 / 0.376      | 0.010 / 0.369 / 0.793 | 0.010 / 0.044 / 0.585      |
| Temporal started→first workflow task       | 0.052 / 0.849 / 4.255 | 0.050 / 0.277 / 1.729      | 0.047 / 0.552 / 1.557 | 0.050 / 0.100 / 1.874      |
| first workflow task→startRun scheduled     | 0.021 / 0.479 / 0.791 | 0.018 / 0.261 / 0.935      | 0.019 / 0.399 / 0.656 | 0.018 / 0.048 / 0.599      |
| startRun scheduled→picked up               | 0.035 / 0.360 / 0.666 | 0.030 / 0.200 / 3.535      | 0.035 / 0.288 / 0.474 | 0.034 / 0.077 / 0.280      |
| startRun picked up→RUN_STARTED             | 0.011 / 0.385 / 0.704 | 0.011 / 0.095 / 0.648      | 0.009 / 0.344 / 0.640 | 0.011 / 0.029 / 0.344      |
| RUN_STARTED→startRun completed (committed) | 0.008 / 0.015 / 0.024 | 0.007 / 0.011 / 0.029      | 0.007 / 0.011 / 0.103 | 0.008 / 0.012 / 0.025      |
| admitted→RUN_STARTED                       | 0.116 / 1.903 / 4.384 | 0.106 / 0.948 / 5.018      | 0.112 / 1.605 / 2.252 | 0.116 / 0.221 / 2.671      |

### Idle cost

CPU and RSS were measured over 30 s. Every process recorded 0 model calls in each window.

| Window                       | Process                               | Capacity 32 CPU % | RSS (MB) at 32 | Capacity 12 CPU % | RSS (MB) at 12 |
| ---------------------------- | ------------------------------------- | ----------------- | -------------- | ----------------- | -------------- |
| Burst, nothing parked        | Rust API                              | 0.17              | 34             | 0.17              | 34             |
| Burst, nothing parked        | Rust workflow worker                  | 0.00              | 28             | 0.00              | 28             |
| Burst, nothing parked        | node harness + TS model-activity host | 0.40              | 240            | 0.80              | 231            |
| Wake, nothing parked         | Rust API                              | 0.17              | 33             | 0.20              | 33             |
| Wake, nothing parked         | Rust workflow worker                  | 0.00              | 27             | 0.00              | 28             |
| Wake, nothing parked         | node harness + TS model-activity host | 0.77              | 229            | 0.87              | 233            |
| Wake, 1000 objectives parked | Rust API                              | 0.17              | 36             | 0.17              | 37             |
| Wake, 1000 objectives parked | Rust workflow worker                  | 0.00              | 34             | 0.10              | 31             |
| Wake, 1000 objectives parked | node harness + TS model-activity host | 2.33              | 352            | 2.03              | 346            |

### Stop drill

`stop-drill.ts 10 100 1000` returned `ok: true` in `r4-stop-drill.log`. The pause survived
restart at every size. After resume, each first replay was admitted and each duplicate was refused.

| Measurement                      | 10 runs          | 100 runs           | 1,000 runs           |
| -------------------------------- | ---------------- | ------------------ | -------------------- |
| `authorizedAtOrAfterPauseCommit` | 0                | 0                  | 0                    |
| `attemptsBegunAfterAck`          | 19               | 109                | 1011                 |
| `admittedAmongThose`             | 0                | 0                  | 0                    |
| `pausedAfterRestart`             | true             | true               | true                 |
| `afterRestartAdmitted`           | 0/10             | 0/100              | 0/1000               |
| `startWhilePausedStatus`         | 409              | 409                | 409                  |
| `otherCompanyAdmitted`           | 10/10            | 10/10              | 10/10                |
| `afterResumeReplayAdmitted`      | 10/10 (replay 1) | 100/100 (replay 1) | 1000/1000 (replay 1) |
| `duplicateReplayAdmitted`        | 0/10 (replay 2)  | 0/100 (replay 2)   | 0/1000 (replay 2)    |
