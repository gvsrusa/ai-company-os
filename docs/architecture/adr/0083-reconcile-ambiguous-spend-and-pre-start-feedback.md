# ADR-0083: Reconcile ambiguous model spend from provider usage records; pre-start feedback

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, worker, agent-runtime, database, contracts, web
- **Requirements:** OPS-002 (spend limits), RUN-003 (budgets), RUN-013 (run readiness), ORG-003
  (planning), NFR-002 (tenant isolation)
- **Amends:** ADR-0069 (resolves the deferred "no reconciliation endpoint" and "no API-side
  readiness check for plan drafts"), ADR-0081 (resolves the deferred "no worker-offline note on
  run preview")
- **Decision maker:** founder (pre-approved implementation, 2026-11-28)

## Context

ADR-0069 keeps a hold in full whenever a paid call may have been billed (a timeout, a lost
answer, a priced answer without usage). The ledger allows `ambiguous → settled`, but only the
run-bound worker could call the settlement, so a founder whose provider later had the real usage
still had to raise the cap. Separately, the spend page measured ledger-worker availability while
the start-run dialog and the plan form did not, and planning left a provably unaffordable
paid-only plan for the worker to refuse after the draft existed.

## Decision

### 1. Evidence: the provider's own record of one answer

- Supported adapter: OpenAI-compatible. Evidence is the stored chat completion read back from
  the endpoint the call was authorized on, `GET {baseUrl}/chat/completions/{id}` (OpenAI
  "Retrieve chat completion"), a `chat.completion` object with `id`, `model`, `created`, `usage`
  (`@aicos/agent-runtime` `retrieveChatCompletionUsage`, `parseUsageRecord`; the format is pinned
  by a retained receipt in `usage-record.test.ts` and a guarded live test,
  `AICOS_LIVE_OPENAI_KEY`). It exists only when the provider retained the completion (OpenAI:
  `store: true`, which the platform does not set); otherwise 404 and the hold stays.
- Correlation: the adapter captures the answer's `id` (`providerResponseId`, only values matching
  `^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$`) on success and on an answer it cannot use (no choice, a
  priced answer without usage). The worker records it on the reservation through
  `auth.model_spend_record_response` (month lock first), before settling or keeping the hold. A
  call that never got an answer (a timeout before any response) has no id: it can never be
  matched and stays ambiguous.
- Matching: the record's `id` equals the captured id; its `model` equals the route's model or a
  dated snapshot of it (`m` → `m-2024-08-06`, `gpt-4` → `gpt-4-0613`); it carries integer prompt
  and completion usage; the endpoint still has the frozen `endpoint_version` (else
  `endpoint_changed`). Not evidence: a monthly or organization usage total, an invoice, or any
  figure typed by an operator — the request carries only the response id, never usage.

### 2. Settlement (migration 0070)

- `model_spend_reservations.provider_response_id` (set once while held/ambiguous; the guard keeps
  it), and `model_spend_reconciliations`: one append-only row per settled hold with the
  reservation, original month, provider response id (unique per tenant), route, endpoint
  version, provider model, usage, reserved and settled micros, overrun flag and actor. ENABLE +
  FORCE RLS; members read; written only by the definer.
- `auth.model_spend_reconcile(reservation, responseId, model, prompt, completion,
endpointVersion)`, granted to `app_runtime`, requires an active owner or admin. It locks the
  reservation's **original month** head, then the reservation, and settles through
  `auth.model_spend_settle` itself with the run in scope for that call only (the same exact
  arithmetic at the frozen tariff, `exceeded_bound` and tariff disabling preserved); then it
  restores the caller's run context. Outcomes: `settled`, `already_reconciled` (replay: nothing
  changes), `already_settled` (the worker settled first with the same usage), `conflicting_usage`,
  `receipt_reused`, `no_response_id`, `response_mismatch`, `endpoint_changed`, `not_ambiguous`,
  `not_found`.
- A late worker settlement and an operator reconciliation serialize on the month lock: one debit.

### 3. API

- `GET /v1/projects/:projectId/spend-limit/holds/:reservationId/reconciliation`
  (`policy.manage`): reads the provider record outside any transaction and returns
  `SpendReconciliationPreview`: endpoint (alias, URL, frozen version), provider usage, frozen
  tariff and bounds, the settlement (charged, change to available, overrun) and available spend of
  that month before and after when a limit binds it; or `matched: false` with
  `unmatched.code` (`not_ambiguous`, `unsupported_route`, `no_provider_response`,
  `endpoint_changed`, `endpoint_unavailable`, `provider_unavailable`, `provider_record_not_found`,
  `provider_record_unusable`, `model_mismatch`).
- `POST` the same path `{ providerResponseId }` (strict): re-reads the record, checks the
  endpoint version under a share lock and calls the definer. 200 `SpendReconciliation`
  (`settled` or `already_reconciled`); audit `model_spend.reconciled` and outbox
  `ModelSpendReconciled` only on `settled`. 409 `spend_reconciliation_unmatched` (no matching
  record: the hold stays), 409 `spend_reconciliation_conflict` (another response id, reused
  receipt, conflicting usage, changed endpoint at settlement), 409 `conflict` (not ambiguous,
  already settled by the worker), 403 member, 404 other tenant.
- `SpendHold.providerResponseId` on `GET …/spend-limit`.

### 4. Pre-start feedback

- Run preview reads the poller observation (`SpendLedgerWorkers`, cached 10 s) **before** its
  transaction and adds a non-blocking `ledger_worker_offline` ("you can still queue this work; it
  waits") or `ledger_worker_unknown` (Temporal could not be asked). `GET
/v1/tenants/:tenantId/ledger-workers` (`run.read`) gives the same to the plan form. Start is
  never refused for availability.
- `apps/api/src/runtime/spend-assessment.ts` shares the read-only spend assessment
  (`spendLimitNow`, `paidRoutes`) between run readiness and planning. Plan creation refuses
  409 `project_spend_limit_exceeded` before the draft is written when a limit binds the month,
  nothing is available and every route the planner may use is paid (each paid call reserves at
  least one micro-dollar). A free route or money left proceeds; the worker's reservation stays
  authoritative when the balance changes or a fallback's cost is uncertain.

### 5. UI

Project → Activity → Model spend: owners and admins get **Reconcile** on ambiguous holds. The
dialog reads the record when opened and shows model, endpoint and version, provider response,
provider usage (model and time), frozen tariff and bounds, held, charged (overrun warning),
available before → after, and the month it counts in; "Settle from provider usage" is enabled
only when matched; otherwise it says why the hold stays. The start-run dialog lists the worker
note with the other non-blocking reasons; the plan dialog shows it above the form.

## Consequences

- Most ambiguous holds from timeouts stay ambiguous: no answer means no id. Reconciliation helps
  for answers that arrived without usable usage, on providers that retain completions.
- The API now makes an outbound call to a tenant's model endpoint with its credential (same
  loopback rule as endpoint creation, redirects not followed, 10 s timeout).

## Deferred

- Only the OpenAI-compatible stored-completion lookup; no other provider's usage API, no client
  correlation header for timeouts, no `store: true` opt-in per endpoint (resolved by ADR-0088).
- The hold list shows the current UTC month only; earlier months' holds reconcile through the
  API by reservation id.

## Tests

- `tests/integration/spend-reconciliation.api.test.ts` (real Postgres, Keycloak, Temporal, the
  real worker and adapter against a provider stand-in that retains answers): a legacy-only worker
  → preview and plan form warn `offline`, run and plan still queue with 0 requests; a failing
  Temporal query → `unknown`; an exhausted paid-only plan → 409, no draft, no request; mixed and
  free-only plans → 201; a returning ledger worker clears the warning after the cache and the
  queued run completes; concurrent starts on the last reservation → one paid call; an
  unmatchable timeout keeps its hold (preview `no_provider_response`, 409, no audit); a provider
  without the record → 409, an operator estimate → 400; matched preview (endpoint, usage, frozen
  tariff, available before/after), member 403, other tenant 404, wrong id 409, member at the
  database refused; settle once, replay `already_reconciled` with one debit and one audit; reused
  receipt 409; operator vs late worker race under the month lock → one debit; worker settled with
  other usage → `conflicting_usage`; changed endpoint → 409, hold kept; previous-month hold
  settles in its original month with overrun flagged.
- `packages/agent-runtime/src/usage-record.test.ts`: retained receipt, refused records (other id,
  no usage, totals), model snapshot matching, lookup (bearer, 404, no redirect, unsafe id), id
  capture by the adapter, guarded live check.
