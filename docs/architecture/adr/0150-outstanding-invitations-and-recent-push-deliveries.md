# ADR-0150: Outstanding invitations, and recent deliveries per browser

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api, contracts, database, web
- **Amends:** ADR-0058 (browser push), ADR-0141 (notification devices), ADR-0142 (last
  notification attempt); the invitation flow of migration 0006
- **Requirements:** ORG-001, NFR-002 (tenant isolation)

## Context

1. The web flow creates an invitation and shows its link once. Owners and admins had no way to
   see which links still work or to withdraw one. The list endpoint returned the newest 100
   invitations of any status, so an open one behind 100 used or revoked ones was unreachable.
   Revoke did not check expiry, and redemption wrote no audit record, so a redeem/revoke race
   could not be reconciled from the audit trail.
2. "Last notification" (ADR-0142) shows one delivery per browser. A later success hides the
   skipped review or unconfirmed network result a founder wants to investigate.

## Decision

### Outstanding invitations

- `GET /v1/tenants/:tenantId/invitations` takes `InvitationListQuery` (`.strict()`):
  `status=open` (optional), `cursor`, `limit` (1–100, default 100, as before). Results are newest
  first by `(created_at, id)`, keyset-paged with the signed cursor codec. The cursor is bound to
  the tenant and the status filter. `InvitationList` gains `nextCursor`.
- `status=open` filters `redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > now()` in
  SQL before the limit. Migration 0133 adds the partial index
  `invitations_open_idx (tenant_id, created_at DESC, id DESC) WHERE redeemed_at IS NULL AND
revoked_at IS NULL`. Expiry is compared at read time, so it stays out of the predicate.
- Items keep the existing status projection. Neither the code nor its digest is selected.
- **Revoke rechecks eligibility.** The UPDATE now also requires `expires_at > now()`. When it
  matches nothing, the row is read again: no row (including another tenant's id) is 404
  `not_found`; a redeemed, revoked or expired one is 409 `invitation_not_open`, with a detail that
  names which.
- **Redemption is audited.** In the redeeming transaction, after `auth.redeem_invitation`
  returns, the API enters the joined tenant and records `invitation.redeemed` with an
  `InvitationRedeemed` outbox event (`role`, invitation id). A person whose existing membership is
  suspended stays suspended. RLS hides the invitation from them, so no audit row is written; the
  redemption itself behaves as before.
- **Races.** Redemption locks the row (`FOR UPDATE`) and revoke's UPDATE takes the same lock.
  Under READ COMMITTED the second statement re-evaluates its predicate against the committed row.
  Exactly one wins: redeem 200 with membership and `invitation.redeemed`, revoke 409; or revoke
  200 with `invitation.revoked`, redeem 404 and no membership.
- **Web.** People on the organization home links owners and admins to
  `/t/:tenantId/people/invitations`. It lists role, note, created and expiry time, 50 per page,
  each with a confirmed Revoke. After a revoke the page reloads with a notice. A 409 or 404 also
  reloads it with "no longer open, nothing changed". On phones the note and expiry fold under the
  role.

### Recent deliveries per browser

- New `GET /v1/me/push-subscriptions/:subscriptionId/deliveries` (`tenant.read`, tenant from the
  verified `X-Tenant-Id`) takes `ListQuery` (default 25, max 100) and returns `PushDeliveryPage`:
  `items` of `PushLastDelivery` and `nextCursor`.
- One item is one `push_deliveries` row with its latest known outcome, explained by the ADR-0142
  allowlist. A 429/503 retry updates its row in place, so a 429 followed by acceptance is one item
  with two attempts.
- Paging is newest planned first by the immutable `(created_at, id)`. `app_runtime` has no UPDATE
  grant on either column, so an update during paging never moves a row between pages. The cursor
  is bound to tenant, caller and subscription. Migration 0133 adds
  `push_deliveries_subscription_page_idx (subscription_id, created_at DESC, id DESC)`.
- Legacy rows keep `attemptedAt: null` (attempt time not recorded). Revoking a browser or a
  404/410 from the push service still deletes the subscription and its deliveries cascade with
  it. The endpoint then returns 404.
- **Isolation.** The subscription is looked up with the caller's own `user_id` under RLS. Another
  member's device, another tenant's, or the caller while suspended is the uniform 404. Reason text,
  provider errors, endpoints, keys and records never leave the server.
- **Web.** Each row of "My notification devices" links to
  `/t/:tenantId/notifications/:subscriptionId` ("Recent deliveries"). The page shows a table with
  the outcome badge and sentence, kind, planned time, last attempt ("Time not recorded" for
  legacy rows) and attempt count, plus the next try for a scheduled retry. On phones the
  secondary columns fold under the outcome. Notification kind and state labels moved to
  `components/push-labels.ts`, a non-client module, so server pages can read them.

## Consequences

- An owner or admin can see whether a link still works and withdraw it, however many consumed
  invitations exist. The audit trail now records both outcomes of an invitation.
- A founder can investigate any recent delivery to one browser, not only the latest.
- Migration 0133 creates only indexes. Neither read depends on them for correctness.
- New stable error code `invitation_not_open` (409).

## Verification

- `tests/integration/invitations-outstanding.api.test.ts` uses real PostgreSQL and Keycloak.
  - An open invitation behind 100 newer consumed ones is found only with `status=open`. Revoking
    it makes its original code fail to join.
  - Tied creation times page correctly. Foreign or tampered cursors get 400.
  - Revoke is refused (409) after expiry while the page is open, after use, and when repeated.
  - A member gets 403. Another tenant and a foreign or unknown invitation id get 404. A malformed
    id gets 400.
  - Six redeem/revoke races each have exactly one outcome. The invitation row, membership and
    audit records agree.
  - A suspended member's redemption stays suspended.
  - No list response contains the code or digest.
- `tests/integration/push-delivery-history.api.test.ts` uses real PostgreSQL with RLS, Keycloak,
  the outbox relay, the push sender and a scripted push service.
  - A 429 then acceptance is one row with two attempts.
  - A skipped review followed by an unrelated success keeps both explanations.
  - Seven tied deliveries page in order while a retry updates one on a later page.
  - Legacy rows keep an unknown attempt time.
  - Revocation and a 410 return 404.
  - A teammate, another tenant, another member's device id and a suspended member get 404.
