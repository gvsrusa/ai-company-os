# ADR-0041: Operational signals, remediation change records, service ownership and policy attestations

- **Status:** Accepted
- **Date:** 2026-11-17
- **Owner:** platform
- **Requirements:** PRD OPS-004 (incident/alert/vulnerability/test-failure intake), OPS-005
  (remediation and change records), OPS-006 (ownership, attestations, reliability metrics);
  builds on ADR-0025 (flag-gated definers), ADR-0028 (tenant-namespaced secrets), ADR-0029
  (`tasks.source = 'incident'`), ADR-0033 (approvals registry), ADR-0036 (service principal),
  ADR-0038 (deployments and rollback)

## Context

Operations could see runs, usage and integration freshness, but nothing recorded what went wrong
in production, who owns a service, how a fix was made and verified, or whether the policies that
gate risky work are still reviewed. Signals arrive from people, from monitoring systems that can
only send webhooks, and from GitHub. Their text is written by outsiders.

## Decision

1. **Signals** (`signals`, migration 0024): kind `incident|alert|vulnerability|test_failure`,
   severity `critical|high|medium|low|info`, origin `api|webhook|github_dependabot`. Reported
   content (kind, severity, title, details, url, external id, received_at) is immutable; the
   application and the remediation task are set once; `closed` is terminal. Deduplication is a
   unique external id per webhook source, per repository (Dependabot) and per company (API).
2. **Threshold and tasks:** a company's `operations_settings.severity_threshold` (default
   `high`, owners/admins via `policy.manage`, If-Match `"0"` creates). A new signal at or above it
   that names an application creates a task in the application's owning project with
   `source='incident'`, `source_ref=<signal id>`, linked from the signal. A signal without an
   application is never assigned by inference: it waits in the triage queue until a person sets
   the application (which then links the task).
3. **Signed webhook** `POST /webhooks/signals/:sourceId`: `signal_sources` hold a
   tenant-namespaced secret reference. `auth.signal_source_target` (flag `signal-webhook`) is the
   only unauthenticated read; the API verifies `X-AICOS-Signature = sha256=HMAC(secret,
"<X-AICOS-Timestamp>.<raw body>")` with a 5-minute tolerance (the same scheme as outbound
   event delivery) and then records the signal **as the tenant's service principal**
   (`withServiceTx`, service action `signals.ingest`, audited `actor_type='service'`). Replays
   inside the window are stopped by the external-id dedupe. Unknown or disabled source, bad
   signature and stale timestamp are one uniform 401; a correctly signed but invalid body is 400.
   Disabling a source is terminal.
4. **Dependabot** `POST /v1/repositories/:id/sync-security-alerts` reads open alerts through the
   GitHub adapter. Each immutable `security_alert_syncs` row records `synced` (with counts),
   `not_enabled` (GitHub 403/404, never zero vulnerabilities) or `failed` (a transient failure
   is recorded and answered 503). Alerts no longer open upstream close their signals.
5. **Untrusted text:** titles and details are stored verbatim, rendered as text, and never copied
   into the task (agents read tasks); the task names the signal id only. Any future agent use
   must wrap them with `untrusted()`.
6. **Change records** (`change_records`): summary, mandatory rollback and verification plans,
   risk `low|medium|high`, `draft → approved → implemented → verified | rolled_back`
   (`verified → rolled_back`). Enforced by a trigger: content is immutable; each step names the
   person in context; a low/medium change is approved by someone other than its author; a
   high-risk change only by an approved `change.implement` request whose target names the record
   (registered in the approvals registry; the target binds a digest of task, summary and plans);
   `verified` needs at least one `change_record` evidence record (`evidence_type='verification'`);
   a rollback may name a deployment, which must itself be a rollback deployment (ADR-0038).
7. **Incident close** requires a verified change record of that incident with evidence (API and
   trigger); other kinds close with a resolution.
8. **Ownership:** `applications.on_call_user_id` (an active member, If-Match on the application);
   `GET /v1/companies/:id/service-ownership` lists application → owning project → department →
   manager → on-call with open signal counts.
9. **Attestations** (`policy_attestations`, immutable): an owner/admin attests
   `approval_policy|execution_policy|access_grants|worker_pools` for 1–366 days (default 90);
   `attested_at` is the database clock (no column grant), so it cannot be backdated. A subject is
   overdue when no unexpired attestation exists.
10. **Metrics** (`OperationsSummary.reliability`, 30-day window): open incidents and
    vulnerabilities by severity, MTTR = mean(closed_at − received_at) over incidents closed in the
    window, change-failure rate = rolled back / implemented over changes implemented in the
    window, and overdue attestations. A zero denominator is `null` ("n/a"), never 0.

## Fix round 1 (migration 0025)

- Dependabot reads follow the Link header's `rel="next"` (100 per page, at most 50 pages, only
  on the API origin). A read cut short (page cap, a failed later page, a next link elsewhere) is
  recorded as `partial` with what was read and closes nothing; only a complete read closes
  signals whose alerts are no longer open.
- A change record links a signal only through that signal's remediation task (`signals.task_id =
change_records.task_id`): an untriaged signal is triaged first, and a signal closes only with
  a change record of its own task (API and triggers).
- `/webhooks/signals` is rate limited per client IP (`SIGNAL_WEBHOOK_IP_LIMIT_PER_MIN`, default 600) before any lookup, like pool heartbeats (ADR-0035).
- The service principal's `signals.ingest` grant is asserted once at startup.

## Amendment: recurring signals (migration 0036)

- A closed signal stays closed. When its alert reappears open — the same origin, webhook
  source / repository / company, kind and external id, received after the prior signal was
  closed — the delivery is recorded as a **new** signal whose `previous_signal_id` names the
  prior one (`Signal.previousSignalId`, audited in `signal.recorded`). It is never silently
  reopened, and it follows the normal threshold/task rules.
- Deduplication compares against the latest occurrence of the alert: an open one is a duplicate.
  The dedupe indexes cover first occurrences; `UNIQUE (tenant_id, previous_signal_id)` makes a
  signal recur at most once, so concurrent deliveries record a recurrence once.
- `signal_recurrence_guard` (insert trigger) checks the prior signal is closed, the same alert,
  and closed no later than the new one's `received_at`; the link is immutable.
- Signed webhooks compare the delivery's signed `X-AICOS-Timestamp` with the prior signal's
  `closed_at`: a delivery stamped before the close (a retry or a replay inside the 5-minute
  window) is a duplicate of the closed signal, not a recurrence. **Resolution caveat:** the
  timestamp has one-second resolution and comes from the sender's clock. A genuine reappearance
  stamped in the same second as the close (or by a sender whose clock lags ours) is treated as a
  duplicate; the sender's next delivery records it. We accept this rather than let a replay
  inside the window create a signal.
- Dependabot (fix round 1, migration 0039): a signal recurs only if it was closed **upstream**,
  i.e. by a complete read in which its alert was no longer open (`signals.closed_upstream`,
  checked by `signal_recurrence_guard` too). A signal a person closed while the alert stays open
  on GitHub is not the alert reappearing: later reads are duplicates of it (no new signal, no
  task). An alert that closed upstream and is open again in a later read is a recurrence.
- One external id names one alert of one kind: a delivery with the same sender and external id
  but another kind is refused with 409 (open or closed prior), never a 500; a recurrence refused
  by the guard (the prior changed meanwhile) is also a 409 to retry.
- Accepted limitation (completion phase 2): a Dependabot signal that a person closed while the
  alert stayed open, and that is later closed and reopened upstream, is not re-raised. The signal
  never had `closed_upstream`, so the reopened alert stays a duplicate of it. Cost: one missed
  recurrence until a person reopens the signal (or the alert is dismissed and raised again).

## Alternatives considered

- Recording webhook signals inside a definer (like GitHub deliveries): rejected; it would also
  have to create tasks and audit rows outside RLS. Only the lookup needs a definer.
- Copying the reported title into the task: rejected (prompt injection into agent runs).
- Per-signal "service credential" API tokens: not built; machines use signed webhook sources.

## Verification

- `tests/migrations/signals.test.ts`: dedupe, immutability, set-once triage, incident close
  rule, change-record state machine and approval gate, attestation bounds, isolation, definer.
- `tests/integration/incidents.api.test.ts`: signature/timestamp/dedupe/uniform 401, service
  principal authorship, threshold and triage, Dependabot synced/not enabled/failed,
  change.implement SoD, close-with-verification, attestations, ownership, metrics, cross-tenant 404.
- `tests/integration/github.live.test.ts`: guarded read-only Dependabot call.

## Consequences

- Closed signals never reopen; an alert reopened upstream after closing is recorded as a new
  signal linked to the closed one (amendment above).
- The service principal can create tasks in any project of its tenant at the database level;
  the boundary is the code path (ADR-0036).
