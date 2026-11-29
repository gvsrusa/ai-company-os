# ADR-0141: My notification devices

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api, contracts, database, web
- **Amends:** ADR-0058 (browser push subscriptions), ADR-0109 (push retries)
- **Requirements:** WORK-002, NFR-002
- **Decision maker:** founder (pre-approved implementation, 2026-11-29)

## Context

The API listed a person's push subscriptions in a tenant and capped them at 20, but the web
control could only turn off the subscription whose endpoint matched the current browser. A
founder who lost or replaced a laptop could not stop its notifications from the new one, and at
the cap the API told them to "turn one off first" with nothing to select. The list also returned
each endpoint URL, which is a delivery capability, to the browser.

## Decision

- **Names.** Migration 0127 adds `push_subscriptions.label` (nullable; 1–60 characters, trimmed,
  no control characters, enforced by the contract `PushDeviceLabel` and a column check). Existing
  rows stay null. `PATCH /v1/me/push-subscriptions/{id}` with `{ label }` (null clears it) renames
  one of the caller's own browsers. `POST` accepts an optional `label`; when it is omitted, the
  browser's existing name is kept. Only the owner can change it: the existing caller-scoped update
  policy applies, and the new grant covers only `UPDATE (label)`.
- **No endpoints in the list.** `PushSubscription` drops `endpoint` and returns `endpointDigest`,
  the SHA-256 of the endpoint in base64url (43 characters). The browser that holds a subscription
  computes the same digest with Web Crypto (`apps/web/src/components/push-digest.ts`) to mark
  "This browser". Keys were never returned and still are not.
- **Revocation of any browser.** Revocation uses the existing caller-scoped
  `DELETE /v1/me/push-subscriptions/{id}`. It applies to that one subscription in that tenant.
  Pending deliveries, including those waiting out a 429/503 backoff, are deleted with it
  (`ON DELETE CASCADE`). Each attempt still loads its delivery joined to the subscription.
  Because the eligibility checks take time, the sender now re-reads the subscription and its
  kinds right before the HTTP request (`PushSender.liveKinds`). A subscription revoked in that
  window gets no request. A revocation that commits during the request itself cannot be
  recalled; the delivery's own update then matches nothing.
- **Already gone.** A subscription already removed, for example after a 404/410 from the push
  service, answers 404. The web treats that as the same outcome: the browser gets nothing more.
- **Isolation.** Another person in the tenant, a non-member, a suspended member and any other
  tenant get a uniform 404 for list, rename and revoke (RLS plus an explicit owner filter). Every
  active member manages their own browsers (`tenant.read`), so no role is refused here.
- **Web.** The tenant home's "Notify me in this browser" panel adds **My notification devices**.
  It is a table showing each browser's name, or "Unnamed browser" with the first 8 characters of
  its id (a short opaque id for unnamed legacy rows), its registration date, its enabled kinds
  and a "This browser" badge. Each row has Rename (dialog) and Revoke (confirmed). On phones the
  date and kinds fold under the name. The cap message points at this list.

## Consequences

- API clients that read `endpoint` from the list must use `endpointDigest`. Only the web app
  consumed it.
- Rename is last-write-wins without a version: the name is personal, low-stakes and touched by
  one person.
- Tests: `tests/integration/push-devices.api.test.ts` (two browsers with the first revoked from
  the second and only the second pushed for the next real event; revocation during a 429
  backoff; revocation while the sender re-checks; recovering a slot at the cap; a 404 after a
  410; label validation; isolation from another person, another tenant, a non-member, a
  suspended member and RLS), and `apps/web/src/components/push-digest.test.ts` (digest parity
  with the API).
