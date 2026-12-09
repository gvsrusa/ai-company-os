# Fair admission under a burst and a wake — 2026-12-09 (ADR-0221, R4 rerun)

> **R4 gate not met on debug builds.** In the burst, 1,000/1,000 runs succeeded with
> 0 submission errors. During the wake, 1,000/1,000 follow-ups succeeded with 0 duplicate
> lifecycle events. Tenant B request→start p95 improved from the 68.1 s unthrottled baseline
> to 8.473 s during the burst and 8.640 s during the wake. Both scenarios exceeded the 2.0 s
> p95 limit on both clocks. This quiet-host measurement covers one run of each scenario.
> Qualification requires three consecutive passing runs of each.

## Configuration

`bench-burst.log` and `bench-wake.log` record separate runs of `scripts/burst-bench.ts` on
an Apple M4 Max (14 CPUs, 36 GiB, Darwin arm64) with local Docker Postgres, Keycloak and
Temporal. Both used `target/debug/aicos-api` and `target/debug/aicos-workflow-worker`.
Admission capacity was 32 with 4 slots of headroom and a 250 ms scheduler interval. The
scripted model made one 250 ms call per run. The TypeScript activity host had 7 model slots
and 1 reserved start slot. Tenant B submitted one task and run per second.

Both clocks end at `RUN_STARTED`. Request→start begins at `agent_runs.created_at` and
queue→start at `admission_requests.queued_at`. A held arrival waited past its first admission
decision. See the [previous R4 runbook](fair-admission-2026-12-07.md) for the commands and baseline.

## 1000-run burst (tenant A), tenant B one run per second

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

## 1000 simultaneous wakes, tenant B one run per second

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

## Admission and start stages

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

## Idle cost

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
