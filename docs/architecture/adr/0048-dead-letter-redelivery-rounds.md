# ADR-0048: Redelivering dead-lettered events in rounds

- **Status:** Accepted
- **Date:** 2026-11-18
- **Owner:** platform
- **Requirements:** PRD INT-012; builds on ADR-0036 (outbox relay, service principal) and
  ADR-0025 (definer functions behind `app.definer`)

## Context

The outbox relay (ADR-0036) retries a failed delivery up to 8 times with backoff, then
dead-letters it. Until now a dead-lettered event stayed undelivered forever: an operator whose
receiver was down for a day had no way to send it again. The administration UI needs a retry
action, and the API had no route for it. Delivery attempts are immutable rows with a unique
attempt number between 1 and 8, and only the tenant's service principal may advance the outbox.

## Decision

1. **Rounds.** Every attempt row carries a `round` (migration 0040). Round 1 is the original
   delivery. A redelivery starts the next round, which again has up to 8 attempts with the same
   backoff; attempts are unique per `(event, subscription, round, attempt)`. Rounds are capped
   at 20.
2. **Requests are records.** `POST /v1/event-subscriptions/{id}/redeliveries` (owner/admin,
   `Idempotency-Key`, audited and published through `recordChange`) inserts one immutable
   `event_redeliveries` row naming the event, the round and the requesting person. The API
   refuses (409) a revoked subscription, an event that was delivered or is still retrying, and a
   round already waiting; another tenant gets 404.
3. **The database enforces the same rules.** A guard trigger accepts a request only for an active
   subscription and only for the round directly after a dead-lettered one; the insert policy
   requires a human requester who is the current user. Under FORCE RLS another tenant cannot
   name the rows.
4. **Queueing without new outbox grants.** People still cannot update `outbox_events`. An
   `AFTER INSERT` definer trigger (owned by the migration owner, `app.definer =
event-redelivery`) clears `published_at` of exactly the event named by the new row of the
   inserting tenant and makes it due now. It is not callable on its own.
5. **The relay** uses the latest requested round for each subscription (1 when none) and counts
   attempts only within it; it sends `X-AICOS-Delivery-Round` alongside the attempt number.
   Subscriptions without a new round are skipped as before, so other subscribers never receive
   an event twice.

## Consequences

- A receiver may see the same event id again in a later round; receivers already deduplicate on
  the event id and the signature covers the same body.
- Delivery history stays append-only and shows each round separately in the UI.
- `outbox_events.published_at` is not write-once: a redelivery sets it back to NULL on an event
  that was already published, and the relay sets it again when the new round ends. The relay is
  the only consumer that decides on it and handles this (per-subscription rounds). Anything else
  must not treat `published_at` as a permanent "published" fact; the outbox backlog metric
  (`outbox_unpublished`, `outbox_oldest_unpublished_at`) counts a redelivered event as unpublished
  again until its round ends, so an old event can briefly raise the oldest-unpublished age.
- The outbox keeps a single writer path per role: the service principal for normal relay
  bookkeeping, the definer trigger for the one transition back to "due".
