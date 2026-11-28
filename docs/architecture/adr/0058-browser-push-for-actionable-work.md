# ADR-0058: Browser push for actionable work

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, worker, database, web
- **Requirements:** OPS-002, OPS-003, WORK-002 (extends ADR-0051's work queue)
- **Decision maker:** founder (pre-approved implementation, 2026-11-28)

## Context

The work queue (ADR-0051) shows what a person can act on, but only when they open the home page.
Founders asked to hear about it while the app is closed: an approval waiting, agent work in
review, a run they started that failed, a task they blocked. The notification must not leak
content to a lock screen, must reach only people who may act on the item, and must not invent a
second, drifting eligibility rule.

## Decision

### 1. Subscriptions (`/v1/me/push-subscriptions`)

- `POST` (create, or update this browser's kinds and keys; 201 / 200), `GET` (the caller's own,
  plus whether push is available and the VAPID public key), `DELETE /:id` (204). Tenant scope is
  the verified `X-Tenant-Id` (TenantGuard; `tenant.read`, so any active member); a `tenantId` in
  the body is rejected by the strict contract, never used as authority.
- Input (`PushSubscriptionCreate`, strict): `endpoint` https only, no credentials or fragment,
  ≤ 1024 chars; `keys.p256dh` a 65-byte uncompressed P-256 point, `keys.auth` 16 bytes (both
  base64url); `kinds` a non-empty, non-repeating subset of the work-queue kinds. At most 20
  browsers per person per tenant.
- Table `push_subscriptions` (0045): `(tenant_id, user_id)` references `memberships`; unique
  `(tenant_id, user_id, endpoint)`, so one browser opts in per organization independently and
  turning it off in one organization leaves the others alone. ENABLE+FORCE RLS: a person reads,
  updates (keys, kinds) and deletes only rows with `user_id = auth.current_user_id()`; inserts
  require a human principal; the tenant's service principal reads rows (to deliver) and deletes
  them (when the push service says the browser is gone). Another person's subscription is a 404.
- The keys are never returned by the API.

### 2. Planning: the outbox relay (worker)

`apps/worker/src/push-plan.ts`, called by the relay (`relay.ts`) for each claimed event in its
own service-principal transaction before webhook delivery. Events that can make an item
actionable: `ApprovalRequested`, `ChangeProposed`, `AccessGrantChanged` (only while requested),
`CapabilityRequested`/`CapabilityRequestChanged`, `TaskTransitioned`, `AgentRunFinished` (the
task's current state decides: `in_review` → review, `failed` → failed run, `blocked` → blocked
task). The planner inserts one `pending` row in `push_deliveries` per subscription in the tenant
that asked for the kind, unique per `(subscription_id, episode)`:

- the **episode** of a task item is the transition into its current state (`task:<id>:<transition
id>`), so a re-delivered or duplicate event is not pushed twice and a task that returns to
  review later is a new episode; approvals are one episode per record, capability requests one
  per state (who decides changes with the state).
- A planning failure is logged and never holds up webhook delivery. Nothing is sent and nobody
  is judged eligible at this point.

### 3. Sending: the API's push sender, with the work queue's own eligibility

`PushSender` (`apps/api/src/notifications/push.sender.ts`) runs in the API process like the
reconciliation scheduler (ADR-0037): `auth.claim_push_deliveries` leases pending rows across
tenants (definer, FOR UPDATE SKIP LOCKED, claim token, ids only), each processed under RLS as the
tenant's service principal (`can('service', 'events.relay')`). It sends from the API, not the
worker, because eligibility must be the work queue's rule and that rule lives in the API
(`WorkQueueService` → `OperationsService` → `ApprovalsService`); re-implementing it in the worker
would drift. At send time:

1. **Active member.** `membershipRole` under the subscriber's own identity, exactly as
   TenantGuard checks a request. Suspended, revoked or removed → skipped.
2. **The item is in their own queue now.** `WorkQueueService.list` for the subscriber with their
   role and RLS as them (read-only; the same call their `GET /work-queue` makes), filtered by
   kind, searched for the record. Not there → skipped. This covers separation of duties for
   approvals, gated-action approver roles, "the failed run's starter" and "the person who
   blocked it" without a second copy of those rules.
3. Kind turned off since planning, or the delivery older than an hour → skipped.

**Creator exclusion vs. task-transition eligibility.** `transitionTask` lets any member with
`task.review` accept a task that names no reviewer, including its creator; the work queue (and
the project dashboard's attention list) never offers a review to the person who created the work
(WORK-002). Push follows the queue: the creator is never prompted to review their own work,
even where the transition rule alone would let them. Push therefore notifies a subset of the
people the API would permit, never anyone it would refuse.

### 4. The message: generic, encrypted, same-origin

- Lock-screen text names only the kind and the company: "A task needs your review in Acme.",
  "A decision is waiting for you in Acme.", "A run you started failed in Acme.", "A blocked task
  is waiting for you in Acme." No title, reason, failure text or any other content. The company
  name is shortened to 60 characters.
- The payload (`PushPayload`, strict) carries `title`, `body`, `tag` (`<kind>:<record id>`, so a
  repeat replaces the earlier notification) and `url`, which must match
  `/t/<tenant uuid>(/segment)*(?tab=name)?` — the same path the web queue links to; no scheme,
  host, `//`, backslash, dot segment, other query or fragment. The service worker re-checks it
  and opens the home page for anything else.
- Encryption per RFC 8291 (aes128gcm) and VAPID per RFC 8292 (ES256), implemented with
  `node:crypto` in ~120 lines and tested against RFC 8291 Appendix A byte for byte. No
  third-party library: `web-push` would add five transitive packages for the same two RFCs and
  would send with its own HTTP client; ours goes through `guardedRequest` (public addresses only
  unless the loopback flag is on, 10 s timeout, 4 KB response cap, no redirects), because the
  endpoint is a URL a browser handed us.
- TTL 4 h, urgency normal. 2xx → sent; 404/410 → the subscription is deleted (its deliveries
  cascade); anything else → failed, recorded with a value-free reason and not retried — the
  queue stays the source of truth.

### 5. Keys and configuration

`VAPID_PUBLIC_KEY` (65-byte point), `VAPID_PRIVATE_KEY` (32-byte scalar), `VAPID_SUBJECT`
(`mailto:` or `https:`) on the API, all three or none; checked at startup (a mismatched pair
refuses to start). None → push is off: `GET` says `available: false`, `POST` answers 503
`push_not_configured`, and the home page says notifications are not set up. No keys are
committed; `.env.example` shows how to generate a pair. Rotating keys invalidates every browser
subscription: browsers re-subscribe the next time the person saves (the client detects a key
mismatch); until then the push service rejects or the subscription is removed on 404/410.
`PUSH_SENDER` / `PUSH_POLL_MS` control the loop.

### 6. Privacy

- Stored: the endpoint (an opaque push-service URL) and the browser's public key and auth secret,
  readable only by their owner and the tenant's service principal; deleted on unsubscribe, on
  404/410, never exported. Deliveries store ids, kind, episode, status and a value-free reason.
- Sent to the push service (Google, Mozilla, Apple…): only ciphertext; the push service sees the
  endpoint, timing and size, as for any Web Push.
- Nothing a model or a user wrote reaches the lock screen except the company name.

## Consequences

- One more background loop in the API (leased, safe in every process) and one definer claim
  function. `push_deliveries` grows by one row per (subscriber, actionable episode); a retention
  sweep can be added with the other operational tables if it matters.
- Best effort by design: a crash between planning and sending, or a push-service failure, loses
  a notification, never an item.
- The queue is evaluated per delivery (bounded: 20 pages of 100); fine for founder-sized
  tenants. A per-record eligibility method on `WorkQueueService` would make it O(1) if needed.
- Not covered: email or mobile push, quiet hours, digests.
