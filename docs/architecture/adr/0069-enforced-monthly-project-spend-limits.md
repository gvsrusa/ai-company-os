# ADR-0069: Enforced monthly project model-spend limits

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** worker, agent-runtime, database, api, contracts, web
- **Requirements:** OPS-002, OPS-003 (spend), RUN-003 (budgets), RUN-008 (fallback), RUN-012
  (private pools), ORG-003 (planning), NFR-002 (tenant isolation)
- **Amends:** ADR-0051 (spend targets stay advisory; a separate hard limit now exists), ADR-0062
  (planning metering), ADR-0046 (pool calls on capped projects)
- **Decision maker:** founder (pre-approved implementation, 2026-11-28)

## Context

The advisory target (ADR-0051) never stops anything. The per-run cost budget is checked before
each step, so a zero budget still allows one paid step; planning checks its cost after the
response; a timed-out call may be billed before a fallback is also billed. Nothing bounded what a
project could spend in a month.

## Decision

### 1. The founder's control

- `PUT /v1/projects/:projectId/spend-limit` `{ limitMicros: int >= 0 | null }` — owners and
  admins (`policy.manage`), `If-Match` (`"0"` creates; stale 412, missing 428), audited as
  `project_spend_limit.updated` (from/to version, previous and new limit, effective month,
  deferral) with outbox `ProjectSpendLimitUpdated`. `GET` (`run.read`) returns the limit, the
  first month it binds, this UTC month's settled and held amounts, the available balance and up
  to 100 outstanding holds with the task run or plan draft behind each.
- The advisory target is unchanged and separate.
- **Activation.** Changing a limit that already binds this month applies now. A new limit applies
  now only when this month's history is fully in the ledger; otherwise it binds from the next UTC
  month and the answer carries `deferral.code = spend_history_unresolved` with the reasons:
  runs or planning runs created before the ledger existed that could have spent in the month
  (historical zero backfills of ADR-0051/0062 included), paid ambiguous holds of the month, or
  paid calls in flight without a bound. Saving again later re-evaluates.
- A limit that applies now may not be below the month's settled + held amount
  (`spend_limit_below_obligations`, 409). Clearing is always allowed.

### 2. Ledger (migration 0055)

- `project_spend_limits` (one per project, versioned, never deleted), `project_spend_months`
  (head per project and **UTC month of call authorization**: `settled_micros`, `held_micros`),
  `model_spend_reservations` (one per physical call attempt). ENABLE + FORCE RLS; members read;
  composite FKs to projects, agent runs and plan drafts; guard triggers keep scope and tariff and
  allow only `held → settled | released | ambiguous` and `ambiguous → settled`.
- The attempt key is `<run id or planning-run id>:<step>:<retry>:<route attempt>`, unique per
  tenant. Task runs use the workflow step sequence, the Temporal activity attempt and 1/2 for the
  route and its fallback; planning uses `plan:1:<route index>`.
- The run-bound worker has no write privilege on the ledger. It calls SECURITY DEFINER functions
  (`auth.model_spend_reserve | settle | release | mark_ambiguous | close_run | capped`) that take
  the tenant and run from `app.tenant_id`/`app.run_id` and see, through `app.definer =
'model-spend'` policies, only the current agent run (queued/running) or generating plan draft,
  that project's limit and month, and that run's reservations. It reads only its own reservations.
- `model_spend_ledger_since()` is the time the migration ran (the history boundary).

### 3. Reservation per provider call

- Bound: `ceil((P × promptRate + O × outputRate) / 1000)` in exact numeric arithmetic (the same
  formula with BigInt in `@aicos/agent-runtime` `reservationMicros`).
- `P` is a documented hard input ceiling (no tokenizer is shipped): the UTF-8 byte length of the
  exact request body the adapter sends (history, tool schemas, settings) plus framing allowance
  (256 + 32 per message + 32 per tool). Byte-level BPE and byte-fallback tokenizers never emit
  more tokens than input bytes.
- `O` is `maxOutputTokens` = min(4096, the run's remaining token budget), sent as `max_tokens`
  by the OpenAI-compatible adapter so the provider enforces it.
- The rates, route, endpoint version, bounds and request digest (SHA-256 of the body) are frozen
  on the reservation. Settlement uses the frozen tariff.
- A paid route without a bound (an adapter that does not enforce an output ceiling) is refused on
  a capped project (`model_cost_unbounded`). Explicitly free routes (both rates 0, e.g. local
  Ollama) reserve zero and remain usable at any limit, including 0.
- Usage above the bound is settled in full, flagged `exceeded_bound`, and disables that route +
  tariff + endpoint version for capped work until the endpoint changes.

### 4. Admission

Under the project/month row lock (`SELECT … FOR UPDATE`), committed in its own transaction before
any network I/O, in the worker, for every task-run model call and every planner call, fallbacks
and retries included:

- `settled + held + reservation ≤ limit` when a limit binds the month, else
  `project_spend_limit_exceeded`;
- on capped projects also the run's own settled + held + reservation ≤ its `maxCostMicros`
  (so a zero run budget no longer allows a paid step there).

A refused task run ends `budget_exhausted` with the reason (MODEL_FAILED recorded, no call);
`model_cost_unbounded` fails it. A refused planning run fails the draft with the reason; its
usage stays measured (nothing was sent). Run preview and start (and through them plan launch and
run intents) diagnose: `spend_limit_exhausted` (blocking, 409 `project_spend_limit_exceeded`)
when a paid route remains and nothing is available, otherwise a `spend_limit_active` note. The
worker's reservation is authoritative.

### 5. Settlement and uncertainty

- A response with usage settles exactly once at the frozen tariff, also when the output then
  fails parsing (an invalid plan) or the run is cancelled afterwards; the difference to the hold
  is released. A second settlement returns the first result and changes nothing.
- The whole hold is released only on proof the request was not sent or was refused before work:
  no connection established (`ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`, `EHOSTUNREACH`,
  `ENETUNREACH`, `UND_ERR_CONNECT_TIMEOUT`) or an HTTP 3xx/4xx (429 included).
- A timeout, reset or lost response, a 5xx, a malformed answer, a priced answer without usage or a
  cancellation in flight keeps the full hold as `ambiguous` (still counted in `held_micros`).
- A crash after authorization: the next attempt of the same step marks earlier held attempts
  ambiguous, and the end of every run or planning run (`finishRun`, planning `finish`) closes any
  hold still open as ambiguous. A possibly sent attempt is never resent under its old hold; each
  retry and fallback needs its own reservation while the earlier ambiguous holds keep counting.
- If a ledger write after the call fails, the hold stays held and is closed as ambiguous later
  (counted in full).

### 6. UTC month

The month is the database's UTC month at authorization. A hold authorized in one month and not
yet sent when the worker sees a new month is released and authorized again in the new month.
Late settlement stays in the original month's bucket. The Usage report keeps its own convention
(runs by creation month, ADR-0051); the ledger figures are labelled separately.

### 7. Private pools

The lease protocol (ADR-0046) may execute a job more than once, so a pool call has no enforceable
bound. On a capped project a paid route of a private-pool employee is refused before enqueue
(preview/start `pool_paid_route_capped` → 409 `model_cost_unbounded`) and again in the worker
before each pool job (`pool_paid_capped`, MODEL_FAILED, no job). Free local routes stay
available. On uncapped projects pool calls are recorded with a zero hold and settled from the
pool's re-validated usage (unknown if a job ran twice).

### 8. UI

Operations → Usage: a "Hard limit" column (limit, left, held; or the deferred limit and its
month) and a "Set/Edit limit" dialog next to the target dialog; the saved message names a
deferral. Project → Activity: "Model spend" with limit, settled, held, available, the deferral
reason and the holds (run or plan draft, route, since, amount). The start-run dialog shows the
new readiness reasons.

## Deferred

- No reconciliation endpoint against provider billing evidence: ambiguous holds stay counted
  for their month (the founder can raise the limit). Settling an ambiguous hold from late usage
  is supported by the ledger function; nothing calls it yet besides the worker.
- No validated tokenizer; `P` is the byte ceiling above. Per-endpoint output parameter
  (`max_completion_tokens` for reasoning models) is not configurable: an endpoint that rejects
  `max_tokens` fails, one that ignores it is caught as an overrun and disabled.
- Per-request or other non-token fees are not modelled.
- The run-budget check inside the reservation applies only on capped projects; uncapped
  projects keep the before-each-step budget check (RUN-003).
- No API-side readiness check for plan drafts (the worker refuses before sending).
- Old worker processes running pre-ledger code during a rolling deploy are not fenced; runs
  created before the ledger count as unresolved history for activation.
- The obligation check on `PUT` reads the month without the ledger lock; a concurrent
  reservation under the previous limit may leave held + settled above a new lower limit, after
  which no further paid call is admitted.

## Tests

- `tests/integration/project-spend-limit.api.test.ts` (real Postgres, Keycloak, Temporal, the
  real OpenAI-compatible adapter against a local stand-in that counts requests): limit edit
  (member 403, other tenant 404, stale 412, missing 428, invalid 400, audit); two runs competing
  for the final micro-dollars → exactly one provider call; planner vs task run → one call, the
  planner's paid invalid answer settled; zero cap → paid start refused (409), worker refuses the
  planner, 0 paid calls, free local run allowed; unbounded paid route refused with 0 calls;
  paid private-pool route refused (preview + 409); timeout then paid fallback → one call each,
  both holds counted, duplicate settlement idempotent; crash after authorization → ambiguous,
  retry marks the earlier attempt ambiguous, activation deferred (`spend_history_unresolved`)
  and not yet binding; UTC rollover (last month's charges do not count, late settlement stays in
  its month, Usage month figures); worker reads only its own reservations, cannot write the
  ledger, a finished run authorizes nothing; reduction below obligations 409.
- `packages/agent-runtime/src/spend.test.ts`: exact reservation math beyond 2^53, input ceiling,
  output ceiling, `max_tokens` in the exact body, unbounded adapters, delivery classification.

## Amendment — 2026-11-28

Migration 0059 resolves the concurrent limit-edit limitation above. A limit PUT must first
create (if absent) and lock the current UTC month's `project_spend_months` row using the same
lock as reservations, then lock the `project_spend_limits` row. Hold both locks through commit;
evaluate activation history and settled + held obligations only after taking the month lock.
This order also applies to first-time activation and clearing a limit.

## Amendment — 2026-11-28 (ADR-0081)

The deferred limitation "old worker processes running pre-ledger code during a rolling deploy are
not fenced" is resolved by ADR-0081: new task runs and planning runs go to a task queue only
spend-ledger workers poll, the route is persisted (migration 0068) and fenced again in the
worker's RLS, and activation counts every legacy-route run or planning run (not only those
created before the ledger) and open paid private-pool jobs. A limit whose month has come is
enforced but declared active (`activeThisMonth`) only once that work has drained
(`spend_work_unfenced`).

## Amendment — 2026-11-28 (ADR-0083)

The deferred "no reconciliation endpoint" is resolved by ADR-0083: an owner or admin settles an
ambiguous hold once, in its original month, through `auth.model_spend_reconcile`, which calls
`auth.model_spend_settle`, from the provider's stored-completion record of the answer whose id the
worker captured (migration 0070). The deferred "no API-side readiness check for plan drafts" is
resolved too: a paid-only plan with nothing available is refused (409
`project_spend_limit_exceeded`) before its draft exists.
