# ADR-0221: Fair admission of distinct tasks and reserved unattended spend

- **Status:** Accepted
- **Date:** 2026-12-07
- **Amends:** ADR-0194 (company pause), ADR-0198 (effect fence), ADR-0202 (fleet stop),
  ADR-0208 (mandate wake), ADR-0069 (project spend limit)
- **Source:** `docs/design/cowork/BATCH2.md` §15; `docs/design/cowork/DECISIONS.md` §2–3;
  R4 (`docs/runbooks/burst-bench-2026-12-01.md`: another tenant's p95 pickup was 68.1 s behind
  a 1,000-run burst)

## Context

Every run that was accepted went straight to Temporal. Under a 1,000-run burst from one tenant
another tenant's run waited behind it (p95 68.1 s). Paid work that nobody watches (runs authorized
to start later, review children, mandate wakes) had no aggregate ceiling per company: each run
had its own cost limit, but nothing bounded their sum, and nothing reserved it before work
started.

## Decision

1. **One admission claim per run, in the dispatcher.** `Dispatcher::decide` calls
   `admission::reservations::admit` before it starts a workflow. That covers direct starts, plan
   launches, authorized starts, review children, wakes and recovered dispatches. The claim is
   `auth.admission_decide` (migration 0202). It is idempotent per run (unique `run:<id>`
   occurrence key), so duplicate deliverers and restarts decide once.
2. **Capacity with headroom.** One pool per deployment: `ADMISSION_CAPACITY` (default 32) slots,
   `ADMISSION_HEADROOM` (default 4). A request is admitted when fewer than capacity − headroom
   slots are in use, or when its tenant uses fewer than headroom slots and any slot is free (a
   bursting tenant never takes the last headroom slots from one that is not). Otherwise it is
   `queued` (reason `capacity`). The API keeps the original 202 response; the dispatch stays
   `pending` with `last_error = 'admission_queued: capacity'`.
3. **Scheduler in rotation.** `auth.admission_claim` takes the deployment admission lock, counts
   slots per tenant (admitted slots and requests leased in this pass), and walks waiting requests
   ordered by: overdue first, then the tenant's turn plus slots in use, then the oldest. It leases
   the chosen dispatches; the API decides them with `Dispatcher::recover`. The job runs in the API
   (`ADMISSION_SCHEDULER=true`, every `ADMISSION_POLL_MS`, default 250 ms) or as
   `aicos-api schedule-admission`.
4. **Deadline.** A request waits at most `ADMISSION_DEADLINE_SECONDS` (default 24 h). Then it is
   `expired` (reason `deadline`). The run fails with `admission_expired: …` and the task is
   ready again. Nothing about an expired request is hidden: the company view lists it for 24 h.
5. **Stops hold, they do not lose work.** A company pause or a fleet stop holds waiting requests
   (`held`, reason `paused` / `fleet_stopped`) without a slot. A held request is checked again at
   most every 5 s and is admitted after resume. Starting new work while paused is still refused
   with 409 (ADR-0194).
6. **Unattended spend defaults to $0.** A run is unattended when it was started by the tenant's
   service principal or from a run intent. Unless an owner authorized it, its envelope is $0
   (bound `unauthorized`): free calls still run, paid calls are refused. An owner may authorize
   at most **$1 per occurrence** and **$10 per company per rolling 24 h**, expiring within 30
   days (`company_admission_limits`, `GET/PUT /v1/companies/:companyId/admission-limits`,
   If-Match on `version`, owner only — an admin cannot consent to spend).
7. **The envelope is the lowest bound.** Per occurrence, the company's rolling 24 h remainder
   (settled in the last 24 h, plus outstanding provider calls, plus open envelopes), the run's
   own cost limit, the mandate's remainder, the project's monthly remainder and the parent run's
   remainder. If authorized limits exist but a bound is exhausted, the request is `held` with that
   bound's reason (`budget_exhausted`, `mandate_exhausted`, `project_cap`, `parent_exhausted`).
8. **Effect-time enforcement in the database.** A BEFORE INSERT trigger on
   `model_spend_reservations` locks the run's envelope and the company spend lock. It refuses
   with `run_effect_refused: unattended_spend_exceeded` when the call would exceed the envelope
   or the _current_ per-occurrence or rolling limit. Lowering or revoking a limit therefore fences
   the next paid call at once. The existing worker fence mapping handles the refusal.
9. **Settlement by triggers, once.** When a provider call settles, is released or becomes
   ambiguous, a trigger moves its amount between `outstanding_micros` and `settled_micros`.
   When the run ends, a trigger on `agent_runs` settles the slot and the envelope. An envelope
   with an ambiguous call stays `reconciliation_required` and keeps the amount fenced until the
   call is resolved. Duplicate terminal updates change nothing.
10. **Lock order.** Fleet advisory (shared) → company row FOR SHARE → company spend lock
    (`aicos-admission-spend:<company>`) → deployment admission lock. A provider call takes the run
    lock, then the company spend lock. Settlement takes only row locks.
11. **RLS.** All three tables are ENABLE + FORCE RLS. app_runtime reads only its active tenant
    and writes nothing directly. The definer functions see rows only while
    `app.definer = 'admission'`. aicos_worker has no privilege on them.

## Consequences

- **Gate not yet met (measurements not qualified).** On a contended laptop another tenant's p95
  start fell from 68.1 s to 4–5 s behind a 1,000-run burst, not to the 2 s target, and was 0.59 s and 5.2 s in two 1,000-wake runs (the second on a loaded machine). The third wake run and the stop drill were not run. Numbers and caveats: `docs/runbooks/fair-admission-2026-12-07.md`. Rerun on a quiet
  machine before relying on the gate.
- Capacity is a deployment setting, not a measurement of worker slots. Set it near the worker's
  real concurrency; too high and Temporal's own queue grows again, too low and the deployment
  idles.
- A slot is leased for the run's maximum duration plus 15 minutes. A run that never reports an
  end holds a slot until then.
- Slice 16 can show a run's disposition through `RunAdmissionDispositions` (contract only).

## Alternatives rejected

- **Per-tenant Temporal task queues.** Workers would need one poller per tenant; it does not
  bound unattended spend.
- **Settlement in a Temporal activity.** Two writers for the same money; the trigger runs in the
  same transaction as the ledger change, so it cannot be lost or applied twice.
- **Holding unauthorized unattended work.** Free work (scripted, local models) would stop for no
  reason; $0 envelopes refuse only paid calls.

## Addendum (2026-12-07): run starts on their own activity queue

**Context.** The R4 reruns showed that most of tenant B's tail is after admission: the Temporal
start, the first workflow task and the `startRun` pickup. `startRun` and `modelStep` shared
`<queue>-model-activities-v1`, so under a burst a newly admitted run's start waited behind model
steps of runs already admitted.

**Decision.**

- `agentRun` schedules `startRun` on `<workflow queue>-start-activities-v1`. The choice is behind
  the patch marker `start-run-queue-v1`: histories recorded before the change carry no marker
  and replay with `startRun` on the model queue, exactly as recorded. The workflow ID, the
  dispatch record and the ambiguous-start handling are unchanged (an ambiguous start is retried
  by the reconciler with the same deterministic workflow ID).
- The Rust hosted worker polls the start queue with `StartActivities`, which serves only
  `startRun`; `ModelActivities` keeps `startRun` so an activity already scheduled on the model
  queue by an older workflow still completes. Both run the same `begin_run`.
- In the debug baseline, the TypeScript scripted-model host used by the tests and by
  `scripts/burst-bench.ts` had eight activity slots, seven on the model queue and one
  reserved on the start queue. The Rust worker's per-queue slots are the SDK default.
- `scripts/burst-bench.ts` reports, per run, queued → admitted → Temporal execution started →
  start acknowledgement recorded (`run_dispatches.settled_at`) → first workflow task →
  `startRun` scheduled → picked up → `RUN_STARTED` → `startRun` completed, from the database and
  the workflow history, plus the start-queue backlog.

**Follow-up (2026-12-09).** `apps/worker/src/worker.ts` now allocates 8 independent slots to
`<queue>-start-activities-v1` alongside 7 `modelStep` slots. The worker database pool in
`tests/support/runtime.ts` uses `max: 8`. The benchmark in `scripts/burst-bench.ts` polls
`<queue>-ledger-v1-{model,start}-activities-v1`.

With release binaries at capacity 32, tenant B’s `startRun` scheduled→picked up p95 fell to
0.129 s (burst) and 0.130 s (wake). The 1,000-run burst passed once at 1.212 s request→start
p95. At capacity 12 the 1,000-wake request→start reached 2.199 s p95 (max 3.487 s).
The stop drill passed at 10, 100 and 1,000 runs. R4 remains open until both clocks reach
p95 ≤ 2.0 s in three consecutive quiet-host runs of each scenario.
See the [measured runbook](../../runbooks/fair-admission-2026-12-09.md).

**Consequences.** One more poller per workflow queue. Deployments must run a worker build that
polls the start queue before running an API whose workflows record the marker; a worker without
it leaves new runs queued at `startRun` (visible as start-queue backlog) until it is upgraded.
