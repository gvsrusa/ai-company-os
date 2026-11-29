# ADR-0101: Push when a delegated plan is ready; an owner reinstates a suspended teammate

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, database, worker, contracts, web
- **Amends:** ADR-0058 (browser push), ADR-0095 (ready plans in the queue), ADR-0096 (owner
  suspension)
- **Requirements:** ORG-001, WORK-001, NFR-002
- **Decision maker:** founder (pre-approved implementation, 2026-11-28)

## Context

1. **Plan ready.** ADR-0095 put a generated plan in its creator's work queue, but a founder who
   delegated a plan and closed the browser had to come back to find it. The push sender already
   had the text for `plan_ready`; nothing planned a delivery and the push URL check refused the
   `?draft=<id>` query the queue link needs.
2. **No way back.** ADR-0096 let an owner suspend a teammate and recorded the gap: a suspended
   membership stayed suspended, and a re-invitation does not change an existing membership
   (migration 0006).

## Decision

### 1. `plan_ready` push (migration 0088)

- `PushKind` gains `plan_ready`, its own opt-in ("Plans ready for review"). No existing
  subscription gains it; a subscription may hold up to 8 kinds. A plan delivery's record is the
  `plan_draft` (CHECK `push_deliveries_record_kind_check`).
- **Durable event.** The planning worker inserts `PlanDraftReady` (aggregate `plan_draft`,
  payload `{ id, planningRunId }`) in the same transaction that stores the proposed tasks and
  moves the draft to `ready`. The worker's run-scoped outbox policy (0004) admits agent runs
  only, so 0088 adds `outbox_events_worker_plan_ready`: only that event type, only for the
  draft whose planning run is the caller's, and only once it is ready. A cancelled or failed
  generation emits nothing.
- **Planning** (`push-plan.ts`). The episode is `plan:<draft>:<planning run>`: one per
  generation. A replayed event plans nothing new (`ON CONFLICT (subscription, episode)`), and
  edits of a ready draft (new versions, `PlanDraftUpdated`) are not push events, so routine
  edits never alert again. One row per opted-in subscription of the tenant; nobody is judged at
  planning time.
- **Sending** (`push.sender.ts`). Unchanged rules: an active member whose own work queue holds
  the item now (`plansReady`: the creator while they may apply plans, otherwise owners and
  admins; not dismissed by the subscriber at the draft's current version; not applied). New:
  the episode must still be current — the draft is `ready` from that same planning run.
  So applying, dismissing, or suspending the recipient before sending suppresses the push; a
  suspended creator's draft falls to the owners' and admins' deliveries (ADR-0095 routing).
- **Destination.** `queueLinkPath` already built `/t/<t>/o/<objective>?draft=<draft>#plan-h`.
  `isSafeAppPath` and the service worker now accept exactly one query: `?tab=<name>` or
  `?draft=<lower-case uuid>`. Anything else (another parameter, an upper-case or partial id, a
  second query) still opens the home page. The objective page reads the draft by id, so a
  draft older than the newest 50 opens too. Lock-screen text stays generic: kind and company.

### 2. Owner reinstatement (migration 0088)

- **Authority.** The owner-only `member.suspend` action covers both owner membership changes
  (no new action: the role matrix is unchanged). Admins are refused (403).
- `GET /v1/tenants/{t}/members/{u}/reinstatement` returns the member (ETag = membership
  version) with the role and design roles they keep, whether they can be reinstated (suspended,
  with an open suspension record), `elevatedRole` (owner or admin), `roleCanReview` and the open
  tasks still naming them reviewer (at most 100) — the reviews that become theirs to decide
  again. A task reassigned during the suspension names someone else and is not listed.
- `POST /v1/tenants/{t}/members/{u}/reinstatement` takes `{ reason, confirmRole? }` and
  If-Match. It calls `auth.reinstate_member(user, expected version, reason, confirmed role)`, a
  SECURITY DEFINER function in the caller's verified user/tenant context. It:
  1. takes the same `pg_advisory_xact_lock` as `auth.suspend_member`, so suspension and
     reinstatement in a tenant are totally ordered;
  2. requires the caller to still be an active owner (403);
  3. refuses the service principal (403), a stale version (412), a membership that is not
     suspended (409), one with no open suspension record to end (409, e.g. suspended outside the
     owner action), and an owner or admin membership whose role `confirmRole` does not name
     (400, `errors[].path = confirmRole`);
  4. sets `state = 'active'` on the existing membership (same user, same role; design roles were
     never removed), increments `memberships.version` and inserts the immutable
     `membership_reinstatements` row (the suspension it ends, actor, reason, time).
     `membership_reinstatements` is ENABLE+FORCE RLS (runtime read: current tenant and active
     member), composite FKs to the suspension (same person) and both memberships, and
     `UNIQUE (tenant_id, suspension_id)`: one reinstatement ends one suspension.
- The API writes `member.reinstated` (metadata: reinstatement and suspension ids, version,
  role, design roles, count of open named reviews) and `MemberReinstated` in the same
  transaction. The reason is never in audit metadata or event payloads.
- **Visibility.** `Member` gains `reinstatement` (who, why, when) while the membership is
  active: owners and admins see it, everyone else sees `null`, as for `suspension`.
- **Reviews.** Nothing is stored about eligibility: the queue, review authority and push sender
  read the current membership and the current reviewer on every request. A task still naming the
  person is theirs again; a reassigned task stays with its new reviewer; a push planned during
  the suspension is checked at send time against the subscriber's current queue.
- **Races.** Two reinstatements of one suspension: the second sees the new version (412). A
  reinstatement racing the suspension of the acting owner: if the suspension takes the lock
  first, the reinstatement is refused (403 under the lock, or 404 by `TenantGuard`) and the
  target stays suspended; otherwise both commit in that order.
- **Web.** People shows "Reinstate" to owners on suspended rows and "Reinstated by … : reason"
  to owners and admins. `/t/{t}/people/{u}/reinstate` shows the access they get back, the open
  reviews that become theirs, a required reason, a required "Restore owner/admin access"
  checkbox for elevated roles, and a confirmation dialog.

## Consequences

- A founder who delegates a plan hears when it is ready and lands on that exact draft's review
  controls; a stale, decided, dismissed or re-routed plan is never announced to the wrong person
  or twice.
- A suspension is reversible by an owner, with the history of both decisions kept and
  attributable; elevated access is never restored implicitly.
- Tests: `integration/plan-ready-push.api.test.ts`, `integration/member-reinstatement.api.test.ts`,
  amended `apps/api/src/notifications/web-push.test.ts` (draft URLs, service worker parity).
