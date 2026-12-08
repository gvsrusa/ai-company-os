# ADR-0088: The run's cost ceiling binds every paid call; stored completion receipts per endpoint

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** database, worker, agent-runtime, api, contracts, web
- **Requirements:** RUN-003 (budgets), OPS-002 (spend limits), RUN-007 (model endpoints),
  ORG-003 (planning), NFR-002 (tenant isolation)
- **Amends:** ADR-0069 (the run budget was enforced only on capped projects), ADR-0083 (resolves
  the deferred "no `store: true` opt-in per endpoint")
- **Decision maker:** founder (pre-approved implementation, 2026-11-28)

## Context

Every run and planning run freezes `limits.maxCostMicros` from the execution policy (default
$1). ADR-0069's reservation function checked that budget only inside the branch for a binding
monthly project limit. On an uncapped project the next paid call was sent unchecked and the
workflow noticed the overrun only before the following step (`exhaustedBudget`), so one call
could take a run past its ceiling.

ADR-0083 settles an ambiguous hold from the provider's stored chat completion, but the adapter
never asked the provider to store it. Providers that retain completions only on request (OpenAI
`store: true`) therefore had nothing to read back.

## Decision

### 1. The run budget binds every paid call (migration 0075)

`auth.model_spend_reserve` (same signature, grants and outcomes) now admits a paid call only when

    run settled + run held + run ambiguous + this call's upper bound <= limits.maxCostMicros

on every project. A binding monthly limit is still checked first (`limit_exceeded`); the run check
follows (`run_budget_exceeded`). The run is counted across UTC months (all of its reservations:
settled at their charge, held and ambiguous at their full hold, released at nothing); each call
is still charged to the month in which it was authorized. Free calls are admitted as before, with
any budget, including zero. Runs recorded before 0015 carry no `maxCostMicros` and keep the old
rule.

Where a budget binds a paid call (the run's, or the project's), a call without an enforceable
bound is refused before any request:

| outcome            | when                                                             |
| ------------------ | ---------------------------------------------------------------- |
| `unbounded`        | the adapter cannot bound usage (no serialized body / no ceiling) |
| `pool_paid_capped` | a paid private-pool route (a pool job may run more than once)    |
| `tariff_disabled`  | this route and tariff once exceeded its declared bound           |

The result carries `binding: 'run' | 'project'` so the worker's failure reason says which ceiling
could not be enforced. Because every run has a budget, a paid private-pool employee is now refused
before dispatch on every project: run preview reports the blocking reason
`pool_paid_route_unbounded` and `POST /v1/tasks/:taskId/runs` answers 409 `model_cost_unbounded`
(the capped-project reason `pool_paid_route_capped` is unchanged). Paid OpenAI-compatible routes on
the platform worker are bounded (`max_tokens` and the exact body); Ollama routes are free.

The same reservation path serves task steps, their fallback attempts and planning route attempts,
so all three are bound by the frozen budget of their run or draft. A provider that reports more
than its declared bound is still charged its actual usage in full, flagged `exceeded_bound`, and
its tariff is then refused for budgeted work.

### 2. Reservations of one run are serialized

The month-head row lock serialized a run only within one UTC month. Two attempts of one run in
different months (an attempt authorized just before midnight UTC and released and authorized
again after it, per ADR-0069) could both pass the run check. The function now takes a
transaction-scoped advisory lock on `hashtextextended('model-spend-run:' || run_id, 0)` before
anything else. Lock order: run, month head, reservations. No other ledger function takes the run
lock, so no cycle is possible.

### 3. Stored completion receipts per endpoint (migration 0075)

- `model_endpoints.store_completions boolean NOT NULL DEFAULT false` (every existing endpoint off);
  `ModelEndpointCreate.storeCompletions` (default false), `ModelEndpointUpdate.storeCompletions`,
  `ModelEndpoint.storeCompletions`. Changing it is an ordinary endpoint edit: `If-Match`, a new
  version, audited (`model_endpoint.updated`). The API allows owners and admins only
  (`policy.manage`). A trigger on the table refuses an insert with `true` or any change of the
  value by anyone else, even through the runtime role directly (42501).
- The OpenAI-compatible adapter includes `store: true` in `serializeRequest` for an opted-in
  endpoint. That one function produces the body that is bounded, digested into the reservation
  and sent. The worker passes the setting from the endpoint row it reads for that route, so each
  task route, fallback target and planning route uses its own endpoint's setting.
- A provider that rejects the parameter answers 4xx. That is a refusal: the hold is released, the
  step does not fall back, and the reason says the endpoint sends `store: true` and that the
  setting can be turned off.
- Settlement is unchanged and still needs the frozen endpoint version, the captured response id,
  a matching model and the provider-reported usage. Because the endpoint must be at the call's
  version, its current setting is the one the call was sent with. A missing record now says
  whether the call asked for storage ("retained nothing") or not (with a hint to turn receipts on
  for later calls). A timeout before any answer still has no response id and stays unresolved.
- UI: Agents → Model endpoints shows a "Completion receipts" column ("Stored by the provider" /
  "Not requested"). The add and edit sheets have a checkbox that explains the provider may keep the
  prompt and response content under its own retention terms. The checkbox is off by default.

## Consequences

- The budget check in `exhaustedBudget` stays, but a paid call can no longer exceed the budget
  unless the provider exceeds its own declared bound. In that case the overrun is recorded in full
  and the tariff is disabled.
- A small budget now refuses calls whose upper bound does not fit, even when their actual cost
  would. Because the ceiling is a hard limit, a refusal is preferred to an unmetered overrun. The
  reason names the amount needed and the amount left.
- Paid private-pool routes and paid adapters without a bound can no longer be used by any run.
  Free local models on pools are unaffected.
- Opting in sends prompt and completion content to the provider's storage. It stays off unless an
  owner or admin turns it on per endpoint.

## Tests

- `tests/integration/run-cost-ceiling.api.test.ts`, with real PostgreSQL, Keycloak and Temporal,
  the real worker and the real adapter against a counting stand-in. Every case runs on a project
  with no monthly limit:
  - an exact fit is sent once; one micro-dollar over is refused with zero requests and nothing on
    the ledger;
  - two attempts of one run race for its last allowance and exactly one is admitted;
  - across midnight, last month's open hold counts against the run, the rest fits exactly and is
    charged to this month, one more micro-dollar is refused, and a reservation waits on the run
    lock;
  - after a timeout (ambiguous, full hold), the paid fallback is refused one micro-dollar short
    and admitted at the exact fit;
  - a planning draft is refused or admitted at the same boundary;
  - an unbounded paid route is refused with no call; a free route runs with a zero budget;
  - a paid pool employee is blocked in preview (409 on start) and a free one is not;
  - a provider overrun is charged in full and the tariff is then disabled.
- `tests/integration/stored-completion-receipts.api.test.ts` covers:
  - the setting: off by default; member 403; other tenant 404; 428 and 412; strict 400; a version
    per change and an audit record; the database refuses a member's insert or update (42501);
  - the captured outbound bodies omit `store` by default and include it only on opted-in task,
    fallback and planning endpoints, and the reservation digest equals the SHA-256 of the bytes
    received;
  - an opted-in call is retrievable and settles once, and a replay is `already_reconciled` with no
    second request;
  - a provider that accepts the flag but retains nothing leaves the hold in full and returns 409;
  - a rejected parameter is a 400 refusal: released, no fallback;
  - an endpoint edit gives `endpoint_changed` with no lookup;
  - a timeout with no response id gives `no_provider_response` and falls back only to a free
    route.
- `packages/agent-runtime/src/spend.test.ts`: `store` is in the bounded body only when opted in,
  and the input bound includes its bytes; a 4xx names the setting and is not transient.
- `tests/integration/routing.api.test.ts`: the cost-budget case now expects a refusal before
  sending (zero calls) instead of an overrun to 600 µ$ on a 500 µ$ budget.

## Addendum (2026-12-07): retention consent enforced by the native API (Cowork 07a follow-up)

The model-settings form asked for retention consent, but the native create and patch handlers
accepted `storeCompletions` from any owner or admin, and the older employee page did not ask.
The rule now lives in `crates/api/src/resources/runtime_config/endpoints.rs`:

- **When an acknowledgement is required.** On create with `storeCompletions: true`; on a change
  from off to on; on a base URL change while storage stays on; and once for a row that is on but
  has no recorded acknowledgement for its current base URL (storage turned on before this
  addendum). The prior setting and base URL come from the row locked `FOR UPDATE`, never from the
  request. Ordinary edits that keep storage and destination need none. Disabling never needs one,
  and an acknowledgement sent with a write that leaves storage off is refused (400), not recorded.
- **What it binds.** `retentionAcknowledgement` (`StoreRetentionAcknowledgement`, strict) carries
  `acknowledged: true`, `companyId`, `baseUrl` and `reviewedVersion` (`null` on create; the
  locked version on edit). Company and base URL must equal the endpoint's company and the base URL
  that will receive stored calls (400 otherwise); a `reviewedVersion` other than the locked
  version is `412 precondition_failed`, so an acknowledgement for one revision cannot be replayed
  onto another. The actor is the authenticated user; a body `actorId` is an unknown key (400).
- **Where it is recorded.** In the existing change audit: the `model_endpoint.created` /
  `model_endpoint.updated` audit metadata gains `retentionAcknowledgement` with `actorId`,
  `companyId`, `baseUrl`, `reviewedVersion`, `resultingVersion` and `reason`
  (`create | enable | destination | review | reaffirm`). No migration.
- **Unchanged.** Default off; owner/admin only (scope and the `model_endpoint_store_guard`
  trigger); `If-Match` is checked before consent (428/412); a create replayed with the same
  `Idempotency-Key` returns the stored response with no second row or audit record, and a
  different acknowledgement under the same key is `idempotency_key_reuse`.
- **Attributable consent** is "the change audit holds an acknowledgement for this endpoint and
  its current base URL". Every API path that turns storage on or moves it records one, so only
  rows turned on before this addendum fail the check. The API refuses any further edit that
  leaves such a row storing until an owner or admin acknowledges (a PATCH carrying only the
  acknowledgement is accepted as the review) or turns storage off.
- **Open: the runtime gate.** The workers that send `store: true` (`crates/workflows` endpoint
  resolution, `apps/worker`) run as `aicos_worker`, which cannot read `audit_events`. Stopping
  storing calls on unreviewed legacy rows before review therefore needs a migration (a recorded
  consent on the row, or a narrow worker-readable check) and is not part of this addendum.
- **Web.** Both entry points (`runtime-actions.ts` create, `admin-actions.ts` edit, used by the
  model-settings page and the employee page) send the acknowledgement only when both
  "store completions" and the consent checkbox are ticked; both pages show the consent checkbox,
  and an acknowledgement problem is shown on it.
- **Tests.** `tests/integration/cowork-store-consent.api.test.ts`,
  `tests/security/cowork-store-consent.api.test.ts`; `stored-completion-receipts` now sends the
  acknowledgement when it enables storage.

## Addendum (2026-12-07): recorded retention consent on the endpoint row (Cowork 08, migration 0206)

Closes the "open: the runtime gate" item above. Decided under the founder's delegation
(`docs/design/cowork/BATCH3.md`, "Decision 2026-12-07: legacy storing endpoints").

- **Marker.** `model_endpoints.retention_ack_base_url` (nullable, at most 500 characters) records the
  base URL an owner or admin acknowledged. `CHECK model_endpoints_retention_ack (NOT
store_completions OR (retention_ack_base_url IS NOT NULL AND retention_ack_base_url =
base_url))` makes storage impossible without consent for the current destination, so moving
  the base URL of a storing endpoint without a new acknowledgement fails (`23514`). Workers keep
  reading only `store_completions` with their existing grants; no worker change.
- **Written with the audit.** The API (`runtime_config/endpoints.rs`) sets the marker from the
  validated acknowledgement in the same statement and transaction that records the
  `model_endpoint.created|updated` audit with `retentionAcknowledgement`; turning storage off
  clears it; an edit that keeps storing keeps the existing marker. The earlier audit-scan
  `attributable()` check is replaced by the marker comparison.
- **Guard.** `model_endpoint_store_guard` now also refuses marker changes by anyone but an active
  owner/admin acting as themselves; `app_runtime` gets `UPDATE (retention_ack_base_url)`.
- **Backfill (0206, one transaction).** Storage is kept, with the marker set and the version
  unchanged, only on storing rows whose `model_endpoint.created|updated` audit holds an
  acknowledgement matching the tenant, company, endpoint and current base URL. Every other storing
  row is turned off (a new version) and keeps serving calls without retention until an owner or
  admin opts in again. The guard and RLS FORCE are suspended only inside the migration and
  restored before commit.
- **Tests.** `tests/migrations/cowork-model-capabilities.test.ts` (backfill outcomes, the
  constraint, restored guard and FORCE, and the worker path: an unacknowledged legacy endpoint
  read as the run worker reads it sends no `store: true` through `apps/worker` while an
  acknowledged one does); `tests/integration/cowork-store-consent.api.test.ts` (marker written and
  cleared by the API, `23514` without it).
