# ADR-0247: Device event preferences and minimum-disclosure Cowork pushes

- **Status:** Accepted (19d: per-device preferences, planning, sender rechecks, payload and
  authenticated click are implemented and tested against real PostgreSQL, Keycloak, the outbox
  relay, the push sender and a scripted push service; display on a real subscribed device,
  foreground/background behaviour and an authenticated click on that device remain outstanding
  device-qualification evidence)
- **Date:** 2026-12-08
- **Owner:** database (0243), api (`notifications/preferences/`), workflows
  (`relay/push/cowork.rs`), contracts (`notification-preferences.ts`), web
  (`notifications/[subscriptionId]`: Cowork alerts and the `open/[deliveryId]` landing page)
- **Builds on:** ADR-0058 (browser push), ADR-0141/0142/0150/0153 (devices, delivery states,
  history, "open current action"), ADR-0193 (device pause), ADR-0237 (turns, 14c), ADR-0243
  (command-bound decisions, 14e), ADR-0231 (routines, 19a–c)
- **Source:** docs/design/cowork/BATCH7.md §19d, DECISIONS.md Batch 7 reservations (0243 / 0247)

## Context

Cowork produces four events a person may want on a personal device: a turn they started ended, an
AI employee asked them something, a tool waits for their permission, and a routine they sponsor
produced an occurrence. The existing Web Push path plans one delivery per subscription and
episode from outbox events, rechecks eligibility as the subscriber before every attempt and sends
generic text with an app path. Cowork records are private to a session's participants, the
question and invocation text is sensitive, and a muted or failed push must never make the
underlying turn, decision or occurrence harder to reach.

## Decision

1. **Four classes, chosen per browser, off by default.** `push_cowork_preferences` holds one row
   per subscription, keyed by the subscription's tenant **and owner** (composite foreign key to
   `push_subscriptions (tenant_id, id, user_id)`), with `turn_complete`, `needs_input`,
   `tool_permission` and `routine_event`. No row means all off, so no existing browser gains an
   alert on upgrade. Existing subscription `kinds`, pauses and history are untouched; the classes
   are deliberately not added to `kinds`.
2. **Revisioned owner edits.** `GET/PUT /v1/me/push-subscriptions/{id}/cowork-preferences`
   returns the four booleans and a `revision` (0 until first saved). PUT carries
   `expectedRevision`; a different revision is `412 precondition_failed` with the current
   revision as ETag, except that a body equal to the stored choices is an idempotent no-op. Only
   the owner reads or writes (RLS: `user_id = auth.current_user_id()`, human kind); the tenant's
   service principal may read to plan and send. Another person's device id, an admin's included,
   is `404`.
3. **One enablement rule.** `push_kind_enabled(kind, kinds, tenant, subscription)` is applied by
   the planner when inserting deliveries and by the sender immediately before every attempt,
   retries included. A class muted after planning is recorded as `skipped_kind_off`; a paused
   device as `skipped_device_paused`.
4. **Atomic planning signals from the source record.** Triggers commit a
   `cowork_push_signal` outbox row in the same transaction as the source transition: a turn
   entering `completed|failed|cancelled` (including through the run-event projection), a 14e
   decision request being created by the run's signed API call, and a routine occurrence being
   decided `fired|skipped|denied|expired`. The aggregate type names no table, so the row carries no
   company and reaches no webhook; its payload is only a state or kind. The relay derives
   recipients from the record as it stands: the turn's starter; for an open, unexpired,
   unanswered request on a live turn, its deciders (starter, session owner and managers); for an
   occurrence, the routine's (or revision's) sponsor and a Run-now requester. Sessions are private,
   so turn and decision recipients come from `auth.cowork_push_recipients`, a definer function
   callable only by the tenant's service principal and reading through its own read-only,
   tenant-bound policies. Episodes are `turn_complete:<turn>`, `needs_input:<request>`,
   `tool_permission:<request>` and `routine_event:<occurrence>:<state>`; the existing unique
   `(subscription, episode)` dedupes relay replay and retries, and CHECK constraints bind each
   class to its record type and episode shape.
5. **Recheck as the subscriber, every attempt and every click.** Before sending and when the
   delivery link is opened, the episode is resolved under the subscriber's own RLS: the turn is
   still visible and theirs and terminal; the request is still open, unexpired, on a live turn,
   and `auth.cowork_turn_decider` holds; the occurrence is in the announced state and the
   subscriber is still its sponsor or requester. Membership is checked first. Otherwise the
   attempt is skipped (`skipped_work_moved` / `skipped_not_member`) or the click shows an explicit
   ended state.
6. **Minimum disclosure.** The encrypted payload is the product name, a generic class sentence and
   the company name (as existing alerts), an opaque tag (a truncated SHA-256 of subscription and
   episode) and the delivery link `/t/<tenant>/notifications/<subscription>/open/<delivery>`,
   which the service worker's existing same-origin path allowlist admits. Prompts, answers, tool
   names and arguments, routine names, actor names and artifact details never leave the
   authenticated page. The landing page requires a session (sign-in returns to it), calls the
   existing action resolver and only then redirects to the session turn, question, invocation card
   or routine.
7. **Distinct facts on the device page.** The browser's own permission is read on that browser
   only and never stored; sender availability (VAPID), device pause, class choices, the last
   device test and the last delivery outcome are each reported separately. The owner-triggered
   test (`POST …/cowork-preferences/test`) sends one generic notification, at most one per browser
   per minute (`429 rate_limited`), records the slot as `network_uncertain` before the request
   leaves, and then the allowlisted outcome and HTTP status. It never retries.

## Consequences

- Muting, pausing, a missing VAPID key or a failed send changes only the delivery record; the
  turn, decision and occurrence remain available in the app.
- Real needs-input and tool-permission events arrive when the hosted 14e integration creates
  decision requests through the signed run API; the signal fires on that insert with no further
  wiring.
- Device display, foreground/background behaviour and an authenticated click on a real
  subscribed device cannot be observed on a host without one; push-service acceptance and
  observed display are recorded separately when an equipped operator qualifies a device.

## Alternatives considered

- **Add the classes to `push_subscriptions.kinds`.** Rejected: every existing opt-in screen and
  constraint would change, and an existing browser could gain classes through a kinds rewrite.
- **Plan inside the hosted workflow or API handlers.** Rejected: transitions also come from the
  run-event projection and the routine scheduler; only a trigger commits the signal with every
  source transition.
- **Send the content path in the payload.** Rejected: the path identifies the session and record;
  the opaque delivery link resolves it only after authentication and a recheck.
