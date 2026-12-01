# ADR-0200: Trusted trace span outbox and OTLP export

- **Status:** Accepted
- **Date:** 2026-12-01
- **Owner:** database, api (exporter, run inspector, /metrics, correlation middleware), contracts
- **Amends:** ADR-0027 (observability), ADR-0196 (pool job phases)
- **Requirements:** OPS-001 (operations), NFR-002 (tenant isolation)
- **Source:** tasks/todo.md R10 and H3; the exporter part of 1d; the trace-integrity part of 5b

## Context

Critical decisions are durable rows: run admission and its end (`agent_runs`), cancellation
requests, tool and publication authorizations that passed the effect fence
(`run_effect_authorizations`), company pause and resume (`company_admission_decisions`), private
pool lease phases (`pool_job_phases`, ADR-0196), execution of approved actions
(`approval_requests`) and read-only provider publication checks (`run_publication_checks`). Nothing
exported them to an OpenTelemetry collector, the only "trusted exporter" was the API reading the
database, and nothing showed an operator when telemetry was behind. Exporting from the request
path would either make a stop depend on the collector or lose evidence when the collector is down.
Caller-supplied `X-Request-Id` (and, potentially, `traceparent`) must never let a caller choose a
trace or impersonate a span producer.

## Decision

1. **Spans are written by the database in the decision's transaction.** Migration 0183 adds
   `trace_spans` and AFTER triggers (SECURITY DEFINER, owner policies keyed on
   `app.definer = 'trace-spans'`) on the decision tables above. A span exists exactly when its
   decision committed; a collector outage cannot roll back or delay a stop.
2. **Stable identity.** Each span has an `effect_id` naming the fact (`run:<id>`,
   `run_admitted:<id>`, `run_cancel:<id>`, `effect:<authorization id>`,
   `company_admission:<decision id>`, `pool_job_phase:<phase row>`, `approval:<id>`,
   `publication_check:<id>`), unique per tenant, so a replayed decision adds nothing. The span id
   is derived from the effect id and the trace id from the platform's own run id (or company /
   approval / job id). A run's trace is rooted at its `agent_run` span (written when it ends);
   every other run span names that root as parent. A review run links the run it reviews; a run
   refused by a company pause links the pause decision's span.
3. **Observer labels from the session, not from the caller.** `api` (`app_runtime`), `pool_api`
   (`app_runtime` inside the pool-token definers), `hosted_worker` (`aicos_worker`), `database`
   (any other session) and `worker_reported` (a private worker's own claim, e.g. its stop report,
   with the worker's clock as an attribute). The label is taken from `session_user`, so the
   run-bound worker cannot present its observations as the API's by setting a GUC.
4. **Bounded content.** Attributes are an allowlist of keys whose values are numbers, booleans or
   strings matching `^[A-Za-z0-9_.:-]{1,64}$` (codes, ids, counts), checked by a CHECK constraint
   and filtered by the writer. Reasons, failure messages, prompts, outputs, targets and
   credentials cannot be stored; a run's refusal is recorded as a code (`company_paused`, ...).
5. **Caller correlation is a link, never authority.** The API validates a caller's `traceparent`
   (W3C, version 00, non-zero ids) and `X-Request-Id` (UUID) and passes them as transaction-local
   settings. The database validates them again and records them only on spans the API itself
   observed, as a link with `source: caller` and the `aicos.caller_request_id` attribute.
6. **Nobody edits a span.** No role has INSERT, UPDATE or DELETE. Members read their tenant's spans
   (tenant + active membership); `aicos_worker` has no access. A guard trigger refuses any change
   to span content, deleting, re-opening an exported span or lowering its attempt count; only the
   export definers move export state forward.
7. **Exporter.** The API runs a background loop whenever `OTEL_EXPORTER_OTLP_ENDPOINT` (or
   `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`) is set, independently of `AICOS_BACKGROUND_JOBS`
   (`TRACE_EXPORT_SCHEDULER=false` disables it). Each pass claims up to 200 pending spans with
   `auth.trace_export_claim` (`FOR UPDATE SKIP LOCKED`, so API instances never send the same span
   concurrently), posts one OTLP/HTTP JSON request over the existing `reqwest` client (no new
   dependency; `OTEL_EXPORTER_OTLP_HEADERS` supported), and settles the batch with
   `auth.trace_export_settle` in the same transaction: exported on 2xx, otherwise one more
   attempt and a bounded error code (`http_503`, `connect`, `timeout`, `request`). Failures back
   off exponentially (`TRACE_EXPORT_BACKOFF_MS`, `TRACE_EXPORT_BACKOFF_MAX_MS`); idle passes wait
   `TRACE_EXPORT_POLL_MS`. A collector that accepted a batch whose settlement then failed would
   receive the same span ids again; collectors deduplicate on ids, and the outbox never mints a
   new id for an old fact.
8. **Export gap on /metrics.** `aicos_trace_export_pending_spans`,
   `aicos_trace_export_failing_spans`, `aicos_trace_export_oldest_pending_age_seconds`,
   `aicos_trace_export_configured`, process counters for exported spans and failed requests, and a
   deterministic alert gauge `aicos_trace_export_gap_alert` (1 when a span has waited longer than
   `TRACE_EXPORT_GAP_ALERT_SECONDS`, default 300). The alert observes only; nothing halts work on
   it.
9. **Operator view.** `GET /v1/agent-runs/{runId}/trace` (`run.read`, so auditors read it)
   returns the run's spans and its review runs' spans, the company pause/resume decisions made
   while it was live, each span's observer and export state, and a pending/exported summary.

## Consequences

- An operator can follow one admission through start, authorizations, pool leases, a pause or a
  cancellation and the run's end, see who observed each fact, and see which facts the collector
  has not received.
- Spans exist only for decisions made after migration 0183.
- Not covered: model spend reservations (only tool and publication authorizations), and fence
  refusals that do not end the run. The exporter uses the API's `app_runtime` login: a distinct
  database login role for the telemetry writer needs a role-provisioning change
  (`infrastructure/compose/postgres/init/01-roles.sh`; `aicos_owner` has NOCREATEROLE) and is left
  open. Brokers do not exist yet, so no broker spans are emitted.
- `auth.trace_export_settle` trusts its caller to have sent the spans it settles; it is granted to
  `app_runtime` only.
