# ADR-0142: Bounded history retrieval for replay, and the last notification attempt per browser

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** worker, api, contracts, database, web
- **Amends:** ADR-0058 (browser push), ADR-0109 (push retries), ADR-0137 (bounded model jobs),
  ADR-0141 (My notification devices)
- **Requirements:** WORK-002, NFR-002
- **Decision maker:** founder (pre-approved implementation, 2026-11-29)

## Context

**Replay.** ADR-0137 bounds each private model job to 1 MB. A long private run records one such
job per step, so its workflow history can grow far past a single gRPC message. The SDK's
`WorkflowHandle.fetchHistory()` asks for server-sized pages. Its connection default for the
receive limit is written as `max_receive_message_length`, which grpc-js does not read, so
grpc-js's own 4 MiB limit applies. Reading such a history over a default connection fails with
"Received message larger than max". The SDK's retry interceptor also retries that
RESOURCE_EXHAUSTED error ten times. The ADR-0137 suite worked around it by raising the limit to
128 MiB, and other suites called `fetchHistory()` directly. Maintainers had no supported way to
retrieve and replay a large execution when they diagnose a founder's failed run or validate a
worker upgrade. The production outcome reconciler only calls `describe()`, so it is unaffected.
A large history is not, by itself, evidence that a run failed.

**Notifications.** "My notification devices" (ADR-0141) shows which browsers are registered. It
does not answer "why didn't this browser alert me?". The sender already records each delivery's
status, reason, HTTP status, attempts and next retry. It does not record when a retried attempt
happened: a 429/503 keeps the row pending with a new `not_before`.

## Decision

### Retrieving and replaying a large execution

`apps/worker/src/history.ts` is the one supported way to do this. It has no migration, and the
worker now depends on `@temporalio/client` 1.25.0 (the version already in the workspace).

- `historyConnection({ address, tls, limitBytes })` opens a connection with an explicit
  `grpc.max_receive_message_length`. By default this is 4 MiB, grpc-js's own limit. The SDK's
  retry interceptor stays in place, except that it never retries a "larger than max" response.
- `readExecutionHistory(service, { namespace, workflowId, runId?, limitBytes?, pageEvents? })`:
  - **Pinning.** `describe` pins the run: the one asked for, or the current one. Every page is
    then requested for that run id.
  - **Bounded pages.** Pages are requested with `maximumPageSize` (256 events at first). When a
    page exceeds the limit, the reader requests it again with the same continuation token and
    half as many events, down to one. After a page fits, the page size grows back.
  - **Too large to read.** The smallest page the server returns is one stored batch of events.
    If even that batch exceeds the limit, the read fails with `HistoryEventTooLarge`. The error
    names the namespace, workflow, run, the first unread event id and the limit.
  - **Other page failures.** Any other failure on a page is retried up to three times with the
    same token, after the connection's own retries. After that the read fails with
    `HistoryReadFailed`. A partial history is never returned.
  - **Missing execution.** A missing workflow or run fails with `HistoryNotFound`.
  - **Checks before return.** Event ids must run from 1 with no gaps, in order. The first event
    must start the workflow. For a closed execution, the last event must close it and the event
    count must equal the `historyLength` that `describe` reported.
- `replayExecution(history)` runs `Worker.runReplayHistory` with the platform's `workflowsPath`
  in an isolated replay worker. It throws when today's workflow code would decide differently.
- **Maintainer command.** `pnpm --filter @aicos/worker replay -- <workflowId> [--run-id]
  [--limit-mib] [--out <file>]` uses `TEMPORAL_ADDRESS`, `TEMPORAL_NAMESPACE` and
  `TEMPORAL_TLS*`. It exits 0 when the history is complete and replays identically, 1 on an
  explicit failure or divergence, and 2 on a usage error. `--out` writes the verified history,
  for example as a replay fixture.
- **Read-only.** Retrieval makes only DescribeWorkflowExecution and GetWorkflowExecutionHistory
  calls. Replay has no activities. Run state, run events, pool jobs and spend are untouched, and
  no model call is made.
- **Suites.** Test suites use `tests/support/history.ts` instead of `fetchHistory()`. The
  ADR-0137 suite no longer raises the receive limit.

### The last notification attempt per browser

- **Migration 0128.** It adds `push_deliveries.last_attempt_at` (nullable; checked
  `IS NULL OR attempts > 0`) and grants `UPDATE (last_attempt_at)` to `app_runtime`. Only the
  service principal can update it, under the existing policy. The push sender sets it whenever it
  makes an HTTP request for a delivery: on acceptance, a final failure, or a 429/503 rescheduled
  on the same row. Existing rows stay null, which means the attempt time was not recorded.
- **`GET /v1/me/push-subscriptions`.** Each item is now a `PushDevice`: the `PushSubscription`
  plus `lastDelivery` (`PushLastDelivery`, null for no recorded attempt).
  - **Which delivery.** It is the subscription's most recent delivery, ordered by
    `coalesce(finished_at, last_attempt_at, created_at)`. The read runs in the caller's tenant
    transaction, so RLS returns only deliveries of the caller's own subscriptions.
  - **Fields.** An allowlisted `state`, with its fixed sentence from `PUSH_DELIVERY_EXPLANATION`;
    `kind`; `plannedAt`; `attemptedAt`; `finishedAt`; `nextRetryAt` (only for
    `retry_scheduled`); `attempts`; and `httpStatus`.
  - **States.**
    - `accepted`: a 2xx response. It means the push service accepted the message, not that the
      browser showed it.
    - `waiting`, `retry_scheduled` and `retries_exhausted`.
    - `rejected`: any other HTTP status.
    - `network_uncertain`: a dropped connection or timeout. The message may or may not have
      arrived, so it is not retried.
    - `skipped_work_moved`: the item is no longer actionable by the subscriber, the episode was
      replaced, a takeover superseded it, or the suspension no longer applies.
    - `skipped_already_alerted`, `skipped_kind_off`, `skipped_expired`, `skipped_not_member`,
      `skipped_not_configured`, and plain `skipped` for any other reason.
  - **What stays private.** Recorded reason text, raw provider and network errors, endpoints,
    keys, record ids and item text never leave the server.
- **Deletion.** Deletion works as before. Revoking a device, or a 404/410 from the push service,
  deletes the subscription, and its deliveries cascade with it. The device and its history
  disappear together.
- **Isolation.** A teammate sees only their own devices. A suspended member and a caller in
  another tenant get the existing uniform 404 from tenant resolution. Below the API, RLS returns
  no delivery to another person's context or another tenant's.
- **Web.** The device table gets a "Last notification" column. It shows a state badge (colour
  only for outcomes), the sentence, the kind, and the attempt or plan time, plus the next try
  when a retry is scheduled. On phones this information folds under the device name.

## Consequences

- Maintainers have one way to fetch and replay a run of any size at the default receive limit.
  An execution with a single batch over the configured limit fails explicitly and names its event.
- The device list explains the last delivery without exposing provider data. Until the dev
  database is migrated to 0128, the list and the sender fail on the missing column. The page
  already treats the list as optional.

## Verification

- `tests/integration/history-replay.api.test.ts` uses real PostgreSQL, Keycloak, Temporal, the
  platform worker and the HTTPS pool loop. A private run has 15 model calls, and its history
  payloads exceed 4 MiB.
  - The SDK fetch over a default connection fails on it.
  - After a platform worker restart, the reader at the default limit returns exactly the events a
    128 MiB read returns. It uses smaller retries, and the pinned read returns the same events.
  - Both histories replay. An altered history does not.
  - Failure cases: an intermediate page fails for its size and then transiently, and is
    recovered with the same token; a persistent failure is explicit; a batch over 512 KiB is
    named; a missing workflow and a missing run are not found; the maintainer command succeeds
    and fails as described.
  - Run, events, pool jobs, spend, history length and model calls are unchanged throughout.
- `tests/integration/push-last-delivery.api.test.ts` covers:
  - no deliveries;
  - a real queue event going through a 429 and a successful retry on the same delivery row;
  - a review reassigned before sending (skipped because the work moved, no request);
  - a dropped connection (unconfirmed, without the error text);
  - latest-of-several;
  - a 410 and a revocation, each removing the device and its history;
  - a teammate, another tenant and a suspended member learning nothing;
  - RLS below the API.
- `apps/api/src/notifications/delivery-explanation.test.ts` covers the state mapping, including
  inherited-property reason strings.
