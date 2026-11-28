# ADR-0072: Production verification follow-up in the work queue

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, worker, database, contracts, web
- **Amends:** ADR-0051 (work queue), ADR-0058 (browser push)
- **Builds on:** ADR-0064 (post-release verification), ADR-0068 (withdrawing a link)
- **Requirements:** LIF-009, OPS-002, OPS-004, OPS-005, NFR-002

## Context

ADR-0068 correctly returns a deployment to `unknown` when the check that decided it relied on a
withdrawn link, and ADR-0064 never treats a linked but unchecked deployment as verified. Both
states were visible only on the deployment's trace and on its Portfolio cell: whoever is
responsible had to go looking. A production release that went out to fix an incident, and that
nobody has checked, should come to the responsible person instead.

## Decision

### 1. The `verification_due` queue kind

`WorkQueueKind` gains `verification_due`; the item's record is the deployment
(`record.type: deployment`) and its link is `{resource: deployment, anchor: verification}` —
the web opens `/t/<tenant>/d/<deployment>#verification-h`, the post-release verification
section where a check is recorded or a flagged check corrected. An item exists for a deployment
when all of these hold, evaluated from the authoritative records on every call (nothing stored):

1. It is **the live production deployment** of its application: the latest `succeeded`
   deployment to `production` (finished last, then created last), the same choice the Portfolio
   makes. A superseded, rolled-back, failed or unfinished deployment, or one to another
   environment, has no item.
2. Its verification status, computed by the verification service's own `summarize`, is
   `unknown`, and either
   - **awaiting the first check**: no check is recorded and at least one link is active (not
     withdrawn). A signal of the application merely near the deployment (the "nearby signals"
     context) is not a link and creates nothing; or
   - **check invalidated**: the deciding check (latest uncorrected observation) relied on a
     withdrawn link (ADR-0068 §5).

`DeploymentVerificationService.followUps` / the exported pure `verificationFollowUp` return the
reason, the episode and since when it is due (the first active link, or the deployment going
live if later; for an invalidated check, the withdrawal that flagged it). No second copy of the
status rule exists.

### 2. Who it goes to

- The application's **on-call person** (`applications.on_call_user_id`, ADR-0041) while they are
  an active member whose role may record checks (`signal.write`: owner, admin, member). Only they
  see it (`actor: you`).
- Otherwise — nobody on call, or the on-call person is suspended, removed or an auditor — the
  explicit fallback is **admins and owners** (`actor: role admin`). The detail says why.
- A caller without `signal.write` (auditor) never sees the kind. Members who are not on call do
  not see it.

### 3. Push (migration 0058)

`verification_due` is **its own push opt-in** rather than being folded into an existing kind:
none of the four (approval, review, failed run, blocked task) describes it, and a person who
wants to hear about failed runs has not asked to hear about releases. Migration 0058 therefore
widens the 0045 CHECKs: `push_subscriptions.kinds` may hold the fifth kind (cardinality 1–5),
`push_deliveries.kind` and `record_type` accept `verification_due` / `deployment`, and a new
CHECK ties the two together (`kind = 'verification_due'` exactly when `record_type =
'deployment'`). RLS, grants and the claim function are unchanged. `PushKind` (contracts and
database types) and the "Notify me" form gain "Production checks".

- **Planning** (`apps/worker/src/push-plan.ts`): on `DeploymentSucceeded` and
  `DeploymentVerificationLinked`, a succeeded production deployment with no check and an active
  link plans episode `verification:<deployment>:unchecked`; on
  `DeploymentVerificationLinkWithdrawn`, a deciding check that cites evidence of a change record
  whose link to that deployment is withdrawn plans `verification:<deployment>:check:<check>`.
  These are the episodes `verificationFollowUp` names.
- **Dedupe:** `push_deliveries` is unique per `(subscription, episode)`. More links on an
  unchecked deployment, several withdrawals invalidating the same check, and replayed events plan
  nothing new. A correction that is itself invalidated later is a new episode (its own check id).
- **Sending** (`PushSender`): unchanged eligibility — active member, the item in the
  subscriber's own queue now (so superseded deployments, recorded checks, on-call routing and
  the fallback are all rechecked at send time) — plus, for this kind, the delivery's episode must
  still be the deployment's current one. Lock-screen text: "A production release needs a
  post-release check in <company>."; URL `/t/<tenant>/d/<deployment>` (no fragment, ADR-0058 §4);
  tag `verification_due:<deployment>`.

### 4. Web

The organization home's "Needs attention" list shows the kind as "Production check due" and its
Kind filter offers "Production checks". The row's title is `<application> · <short revision> in
production`.

## Consequences

- An unchecked production fix, or one whose evidence was withdrawn, reaches a person without
  their visiting the trace, and goes away by itself once a check or correction is recorded or a
  newer release goes live.
- The queue reads one live production deployment per application plus its checks, links and
  withdrawals per call; fine for founder-sized tenants.
- Existing browser subscriptions do not receive the new kind until their owner turns it on.
- Not covered: staging follow-ups, reminders after a delay, escalation beyond admins and owners.
