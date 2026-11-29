# ADR-0145: Bind Home's plan Dismiss to the handoff its reader saw; show and announce ready plans a suspension hands over

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api (operations, people, planning), contracts, worker (push planning), web
- **Amends:** ADR-0095 (ready plans in the work queue), ADR-0096 (member suspension), ADR-0101
  (plan-ready push and reinstatement), ADR-0104 (takeover alerts), ADR-0139 (plan review handoff)
- **Requirements:** LIF-003, ORG-001, NFR-003

## Context

1. **A stale Home tab could dismiss a new assignment.** ADR-0139 bound queue dismissals to the
   review assignment revision and let the API compare an expected revision, but the `plan_ready`
   queue row returned only `dismissVersion`. If Alice opened Home, handed the plan to Bob and Bob
   handed it back, the draft version was unchanged, so Alice's original tab dismissed the _new_
   assignment.
2. **Suspension moved ready plans silently.** The suspension preview listed named task reviews
   only. A ready plan whose holder (its latest assignee, or the creator of a plan never handed
   off) is suspended falls to owners and admins (ADR-0095, ADR-0139), but nobody saw that before
   confirming, and no takeover alert (ADR-0104 covers failed and blocked tasks only) told them.

## Decision

### 1. Dismiss carries the observed assignment revision

- `WorkQueueItem.dismissRevision` (`plan_ready` only): the current assignment revision, `0` for a
  plan never handed off. Home binds both `dismissVersion` (If-Match) and `dismissRevision` into
  the server action, which always sends `{ assignmentRevision }`, revision 0 included.
- The API compares both under the existing draft row lock (`FOR UPDATE`, shared with handoffs).
  A former recipient is refused 403 (`forbidden`); a recipient whose form names an older
  revision gets 412 (`precondition_failed`); neither writes anything. A repeated valid dismissal
  returns the same row (unique per reader, version and revision); it stays personal.
- Web: 412 says the plan changed or was handed off and nothing was dismissed; 403 says it no
  longer waits for the reader. The page revalidates, so the row shows its current holder.

### 2. Ready plans in the suspension and reinstatement previews

- `MemberSuspensionImpact` and `MemberReinstatementImpact` gain `readyPlans` (draft, objective,
  title, project, company, `heldAs: creator | assignee`) and `readyPlansTruncated` (100 at most,
  oldest first); reinstatement gains `roleCanApplyPlans`. Held means: the latest review
  assignment names the person, or the plan was never handed off and they created it. A creator
  who handed a plan away does not hold it. Read-only; owners only (`member.suspend`).
- Reinstatement restores nothing explicitly: routing is derived, so the person holds again only
  the plans that still name them (or that they created and nobody was handed).
- The suspension audit records `heldReadyPlans` and `heldReadyPlansTruncated`.
- Web: a shared "Ready plans" section on both previews (plan link to the exact draft, company,
  "Waits for them as"); the suspend confirmation counts plans that fall to owners and admins.

### 3. Takeover alerts for ready plans

- On `MemberSuspended`, the push planner (`planTakeoverCandidates`) reads the plans the person
  holds, only while the named suspension is open and their role has `task.write` (otherwise the
  plan already belonged to owners and admins). Episode:
  `takeover:<suspension>:plan:<draft>:<planning run>[:review:<assignment>]`, kind `plan_ready`,
  for active owners and admins other than the person. The unique (subscription, episode) key
  makes a replayed event plan nothing.
- At send time (`planReadyEpisodeCurrent` → `planTakeoverCurrent`), the alert is sent only while
  the plan is still ready in that queue episode, still routed to owners and admins, its holder
  still suspended in that very suspension, and the subscriber still has the item, the opt-in and
  the subscription (ADR-0141 re-read). Reassigned, applied, cancelled, reinstated or revoked
  during backoff: skipped or removed.
- `planTakeoverHold`: a takeover alert is skipped when the subscription was already sent the
  plan's own alert for that episode; the plan's own alert is skipped once a takeover alert for
  the same subscription and episode is pending or sent. Lock-screen text is the existing
  takeover text; the URL opens the exact draft.

No migration: the episode carries suspension, draft and assignment, and `push_deliveries`
already has `(subscription_id, episode)` unique.

## Consequences

- A Home tab can no longer act on a plan episode its reader did not see.
- Owners see, before confirming, which ready decisions a suspension hands them, and opted-in
  owners and admins are told once when it happens.
- Touches `apps/api/src/notifications/push.sender.ts` (owned by another stream) in two lines:
  the extra hold and the takeover flag for the payload text.

## Evidence

- `tests/integration/plan-dismiss-takeover.api.test.ts` (real PostgreSQL, Keycloak, Temporal,
  outbox relay and push sender): revision zero, Alice → Bob → Alice (412, then once), former
  recipient, racing handoff, another tenant; previews for a suspended creator, assignee and a
  creator who handed the plan away; replay; reassign, apply, revoke and reinstate during backoff.
- `apps/api/src/operations/plan-takeover.test.ts`: episode parsing.
