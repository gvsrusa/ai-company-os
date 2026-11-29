# ADR-0096: An owner suspends a teammate; push for staging invalidation and migration closure

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, database, worker, contracts, authz, web
- **Amends:** ADR-0058 (browser push), ADR-0089 (staging invalidation queue), ADR-0086
  (consumer migrations ready to close), ADR-0020/ADR-0025 (member directory)
- **Requirements:** ORG-001, OPS-003, LIF-009, NFR-002
- **Decision maker:** founder (pre-approved implementation, 2026-11-28)

## Context

1. **Push gap.** `staging_invalidated` (ADR-0089) and `migration_ready` (ADR-0086) are
   actionable work-queue items, but no browser push delivered them. The sender already had text
   for both. Its URL builder also dropped the queue link's anchor, so a notification opened the
   right page but not the control the item is about.
2. **No way to end access.** The database and `TenantGuard` already treat a `suspended`
   membership as no membership. The people API could only list members and edit design roles,
   so a founder could invite a collaborator but not remove one after the invitation was
   redeemed.

## Decision

### 1. Two new push opt-ins (migration 0083)

- `PushKind` gains `staging_invalidated` and `migration_ready`, each its own opt-in. No
  existing subscription gains them; the browser control lists them unticked for a saved
  subscription ("Staging evidence changes", "Migrations to close"). A subscription may hold up
  to 7 kinds. A migration delivery's record is the `consumer_migration`; a live-release
  delivery's record is the deployment (CHECK `push_deliveries_record_kind_check`).
- **Episodes.** The shared module `packages/database/src/staging-invalidation.ts` holds the one
  staging decision (`stagingCheck`, `stagingInvalidation`, `addressedBy`, moved from the API
  unchanged; the API re-exports them) and the two episode functions:
  - `stagingInvalidationEpisode(d)` = `staging:<production deployment>:<invalidation key>` while
    the invalidation is unaddressed. The key is the work queue's own (ADR-0089), so the same
    invalidation replayed, or announced by a second event, is one episode, and a later
    invalidation is a new one.
  - `migrationReadiness(m)` = `migration:<migration>:<task transition>`: the migration is
    open, on a deprecated version, and its task's transition into `accepted`/`cancelled`
    names the readiness episode.
- **Planning** (worker, `push-plan.ts`). One event may now open several items. Deployment
  events (`DeploymentSucceeded`, `DeploymentFailed`, `DeploymentRolledBack`,
  `DeploymentVerificationRecorded`, `DeploymentVerificationLinkWithdrawn`) plan
  `staging_invalidated` for each application's live production deployment (latest succeeded)
  that is the event's deployment or is bound to it as staging evidence. `TaskTransitioned`
  plans `migration_ready` for open migrations whose task it is. As before, one row is planned
  per opted-in subscription of the tenant per episode (`ON CONFLICT (subscription, episode) DO
  NOTHING`). Nobody is judged eligible at planning time.
- **Sending** (API, `push.sender.ts`). At send time, unchanged: the subscriber must be an
  active member and the item must be in their own work queue, evaluated as their
  `GET /work-queue` (routing to the on-call person or admins and owners; `catalog.write` for a
  migration). New: the delivery's episode must still be current, recomputed under the
  subscriber's RLS (`its episode is no longer current`). So an addressed invalidation, a
  superseded release, a closed migration, a changed responder, a lost role and a later
  invalidation each suppress the planned push.
- **Destination.** `queueLinkPath(tenant, link, recordId)` in `@aicos/contracts` builds the
  page, tab and anchor of a queue link. The web queue (`queueHref`) and the push payload both
  use it, so a click lands on the same control (`#verification-h`, `#recovery-h`,
  `#migration-<id>`, `#handoff`). `isSafeAppPath` and the service worker accept an optional
  `#<element id>` (lower-case letters, digits, hyphen, at most 80 characters). Anything else
  still opens the home page. This also adds anchors to the existing `verification_due` and
  `failed_handoff` notifications. Lock-screen text stays generic: the kind and the company.

### 2. Owner suspension (migration 0083)

- **Authority.** The new action `member.suspend` belongs to owners only (`OWNER_ACTIONS`).
  Admins keep everything else.
- `GET /v1/tenants/{t}/members/{u}/suspension` returns the member (ETag = membership version),
  whether they can be suspended (not yourself, active) and the open tasks naming them reviewer
  (at most 100, `namedReviewsTruncated`). It is shown before confirmation. The service identity
  and ids outside the tenant are 404.
- `POST /v1/tenants/{t}/members/{u}/suspension` takes `{ reason }` (1–500 characters) and
  If-Match. It calls `auth.suspend_member(user, expected version, reason)`, a SECURITY DEFINER
  function running in the caller's verified user/tenant context. The function:
  1. takes `pg_advisory_xact_lock` on the tenant, which serializes every owner membership
     change;
  2. then (READ COMMITTED, so each statement sees what committed before the lock) requires the
     caller to still be an active owner (403);
  3. refuses the service principal (403), yourself (409), a stale version (412) and a
     membership that is not active (409);
  4. sets `state = 'suspended'`, increments `memberships.version` and inserts the immutable
     `membership_suspensions` row (actor, reason, time), all together.

  The API writes the `member.suspended` audit event and the `MemberSuspended` outbox event in
  the same transaction. The audit metadata carries the suspension id, the version and the
  count of open named reviews. The free-text reason is never in the audit metadata or the
  event payload.
- **Race.** Two owners suspending each other are ordered by the lock. The second finds itself
  suspended and is refused (403), or `TenantGuard` refuses it outright when it arrives after
  the commit (404). The trigger `memberships_last_owner` additionally refuses any update, by
  any path, that leaves a tenant without an active owner.
- **What stays.** Nothing is deleted or reassigned. Tasks, transitions, acceptance receipts,
  audit rows and every FK to the membership stay, and the directory keeps listing the person
  (state `suspended`), so their name still resolves. The next request in that tenant fails the
  guard (404), even with a live session. Push deliveries are skipped (`not an active member`).
  Memberships in other tenants are untouched.
- **Named reviews.** Tasks naming the suspended person stay as they are. ADR-0094's
  `reviewer_unavailable` item lists them for owners and admins, who reassign them with the
  version-checked reviewer change. The suspension grants no review authority.
- **Directory.** `Member` gains `version` and `suspension` (who, why, when). Owners and admins
  see the suspension; everyone else sees `suspension: null` with the state.
- **Web.** People (tenant home) gives owners a "Suspend" link for each active teammate other
  than themselves. Suspended rows show who suspended them, when and why. The page
  `/t/{t}/people/{u}/suspend` lists the open named reviews, takes the reason and confirms in a
  dialog before submitting.

## Consequences

- A founder who relies on browser notifications hears about an invalidated live release and a
  migration ready to close, opening the exact form. Duplicate events never send twice, and a
  stale episode is never sent.
- A departing collaborator loses access in one owner action. Their history stays attributable,
  and the tenant always keeps an active owner.
- There is no reinstatement action yet. A suspended membership stays suspended until one is
  added (by a later decision), and a re-invitation does not change an existing membership
  (migration 0006).
- Tests: `integration/member-suspension.api.test.ts`,
  `integration/staging-invalidation-push.api.test.ts`,
  `integration/migration-ready-push.api.test.ts`; amended `push.api`, `verification-due`,
  `check-recovery` (notification URLs now carry the anchor), `web-push.test.ts`,
  `policy.test.ts`.
