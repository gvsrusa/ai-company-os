# ADR-0090: Price accepted tasks from the spend ledger; outstanding holds across months

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, contracts, database, web
- **Requirements:** OPS-002 (cost per accepted task, spend limits), NFR-002 (tenant isolation)
- **Amends:** ADR-0051 (cost per accepted task read run summaries only), ADR-0069 (holds of the
  current month only, at most 100), ADR-0083 (reconciliation reachable only for this month's
  holds in the UI)
- **Decision maker:** founder (pre-approved implementation, 2026-11-28)

## Context

Cost per accepted task priced every attempt from `agent_runs.usage.costMicros`, the worker's
own running total. The spend ledger (ADR-0069) records every physical provider call and settles
it from provider usage, later also from the provider's stored receipt (ADR-0083). These are two
sources: a fallback call kept ambiguous adds nothing to the run summary, and its later settlement
never reached the report. A founder could settle a charge and still see an understated cost, and
a task counted as "fully priced", for the employee they were judging.

Separately, the project screen listed only the current UTC month's holds, at most 100, so a
receipt obtained after month-end could be reconciled only by someone who knew the reservation id.

## Decision

### 1. One source per run, never added together

Each run created up to a task's acceptance is priced from exactly one source:

| Source        | When                                                                      | Known charge                                      | Accounted for when                                      |
| ------------- | ------------------------------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------- |
| `ledger`      | `execution_route = 'ledger'` (ADR-0081: every physical call is reserved)  | Σ `settled_micros` of the run's reservations      | the run ended and no paid call is `held` or `ambiguous` |
| `run_summary` | outside the ledger and no reservation of the run exists (before ADR-0069) | `usage.costMicros`                                | it has a cost figure                                    |
| `partial`     | outside the ledger but some calls were reserved (a worker version mix)    | the larger of the two figures (both lower bounds) | never                                                   |

- Ledger pricing sums every physical call once: failed attempts, fallback calls and calls
  settled late (by the worker or from a receipt) included; released calls are zero.
- A run summary and ledger settlements are never added: for a `partial` run the summary may
  already contain the same calls' charges. Neither figure is complete, so the run is never
  accounted for and its task never enters the fully priced average.
- A paid call (`prompt_per_1k_micros > 0 OR completion_per_1k_micros > 0`) still `held` or
  `ambiguous` makes the run unaccounted; its held amount is reported as exposure (an upper
  bound, not a charge), with a flag when the call had no bound (reserved 0). A free call left
  ambiguous costs nothing and does not block accounting.
- The task's figures sum its runs; `runsWithoutCost` now counts runs not accounted for (no figure,
  an unresolved paid call, or partial). `fullyPriced` and the average are unchanged in meaning:
  at least one run, every run accounted for.
- Grouping stays by acceptance month. Each attempt lists the UTC months its calls count in
  (`ledgerMonths`) and every receipt settlement (`corrections`, from `model_spend_reconciliations`)
  with the call's original month, so a late correction is linked to the month whose balance it
  changed, not to the acceptance month or the current one.
- The report is a read: it runs one statement per figure inside the tenant transaction and never
  writes the ledger (asserted by snapshotting every ledger row around reads).

### 2. Outstanding holds across months

- `GET /v1/projects/:projectId/spend-limit/holds?month&state&cursor&limit` (`run.read`, like the
  limit itself): unresolved positive holds (`held` or `ambiguous`, `reserved_micros > 0`) of every
  UTC month by default, optionally one month and/or one state, oldest first by `(created_at, id)`.
- The cursor is the codec's HMAC-tagged keyset (exact timestamptz text and id), bound to the
  tenant, project, month filter and state filter; replaying it against another listing is
  `invalid_cursor` (400). Equal timestamps are ordered by id, so a walk over an unchanged dataset
  returns every hold exactly once.
- Each item carries its accounting `month` and `receipt`: `available` (ambiguous, a captured
  provider response id, an OpenAI-compatible route), `call_in_progress` (held),
  `no_provider_response`, `unsupported_route`. The page carries `balances`: settled and held of
  each month on the page and of the current month, each separately, flagged `current`.
- Reconciling reuses ADR-0083 unchanged: the same preview and settlement endpoints and permissions
  (`policy.manage`), which settle in the reservation's original month. A hold settled between
  listing and opening previews as `not_ambiguous` and the settlement is refused (409).
- Migration 0077 adds the partial index `model_spend_reservations_outstanding_idx (tenant_id,
project_id, created_at, id) WHERE state IN ('held','ambiguous') AND reserved_micros > 0` for the
  cross-month keyset; no data changes. Delivery cost joins reservations through the existing
  `(tenant_id, run_id, step)` index.

### 3. UI

- Operations → Usage → Cost per accepted task: each attempt shows its known charge, its source,
  unresolved calls and their held amount, a note for partly recorded runs and each receipt
  settlement with the month it counts in. Project and total rows show unresolved exposure.
- Project → Activity → Outstanding holds (below the current month's spend): filter by month and
  state, the listed months' balances apart from the current one, 50 per page with First/Next
  links, and the existing Reconcile dialog for owners and admins.

## Consequences

- Known cost per accepted task can rise after acceptance (a receipt settles a fallback) and a task
  can enter the average later; both are the intended correction. Runs from the worker-version mix
  (`partial`) are excluded from averages permanently; they are few and say why.
- No new write path, permission or table; the RLS of `model_spend_reservations` and
  `model_spend_reconciliations` (members read) applies to both reads.

## Tests

`tests/integration/spend-cost-holds.api.test.ts`: a settled call plus an ambiguous fallback,
reconciled (known cost rises by exactly the settled amount, the task enters the average only
then, reads leave every ledger row unchanged, replay counts once); operator and late worker
racing on one call; historical, partial, unbounded-in-flight and free-ambiguous runs; a
cross-month acceptance whose correction lands in the original month while the current month's
balance stays fixed; 130 holds over two months with equal timestamps paged without omission or
duplicate, month and state filters, cursors refused across listings; receipt availability, a hold
settled between listing and opening, members (list yes, preview and settle 403), other tenants
(404) and invalid input (400). `tests/integration/blocker-cost-setup.api.test.ts` covers the run
summary source for runs from before the ledger.
