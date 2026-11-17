# ADR-0025: Unauthenticated and pre-membership paths use flag-gated SECURITY DEFINER functions

- **Status:** Proposed default (M4)
- **Date:** 2026-11-17
- **Requirements:** INT-011 (webhooks), ORG-001 (invitations), SEC-001

## Context

Two flows must touch tenant rows before any tenant context or membership exists:

- **GitHub webhook deliveries:** these are unauthenticated. The signing secret must be looked up before anything can be verified.
- **Invitation redemption:** the person is not a member yet.

## Decision

Each flow gets a narrow SECURITY DEFINER function (`auth.webhook_target`, `auth.record_webhook`,
`auth.redeem_invitation`):

- Each sets a transaction-local `app.definer` flag on entry and clears it on exit.
- The owner role gets RLS policies that apply _only_ while that flag is set, so ordinary owner connections still see nothing.
- The webhook functions record a delivery once (deduplicated per connection) and mark matching PRs `needs_refresh`. Nothing else changes.
- Webhooks never change PR state directly. A later authenticated refresh re-reads GitHub, per SAD §12.2.
- Redemption accepts only a hash of the code, single-use, unexpired and unrevoked. It never changes the role of an existing member.

## Alternatives considered

- A separate BYPASSRLS role for intake would be broader and harder to audit.
- A dedicated service user with tenant membership has no natural tenant.

## Verification

- `tests/integration/engineering.api.test.ts`: signature, tamper, duplicate and unknown-connection cases, and PR invalidation.
- `tests/integration/invitations.api.test.ts`: single use, expiry, revocation, role preservation and brute-force limit.

## Re-evaluation trigger

More unauthenticated integrations. At that point, consolidate them behind an inbox service.
