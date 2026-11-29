# ADR-0089: GitHub deployments finish without Refresh; live releases whose staging evidence stopped holding

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, database, contracts, web
- **Amends:** ADR-0038 (builds and promotion), ADR-0051 (work queue), ADR-0072 (verification
  due), ADR-0085 (staging provenance)
- **Requirements:** LIF-009, OPS-003, INT-011

## Context

1. **A finished GitHub deployment stayed "in progress".** A GitHub deployment's outcome is only
   read when someone presses Refresh. Until then the release lane (one approved or in-progress
   deployment per application and environment) stays occupied, the next promotion waits, and
   post-release verification does not start.
2. **A staging invalidation after promotion was silent.** A staging check correction or a link
   withdrawal can legitimately commit after a production deployment was promoted on that staging
   evidence. The production trace then says the evidence no longer holds, but only someone who
   reopens that trace notices.

## Decision

### 1. A delivery prompts a read; a catch-up covers missed deliveries (migration 0076)

- `deployment_status_reads`: one row per GitHub deployment the platform reads on its own — the
  pending prompt (time and delivery id), when the next read is due, a lease, and the last read
  (time, trigger `webhook`/`catch_up`, result `in_progress`/`finished`/`already_finished`/`failed`,
  a value-free detail, consecutive failures). ENABLE+FORCE RLS: members read; only the tenant's
  service principal (role `service`) updates, through column grants; nobody inserts at runtime.
- The webhook intake (signature-verified, recorded once by `auth.record_webhook`) calls
  `auth.flag_deployment_status` for a `deployment_status` delivery: it marks due only an
  in-progress GitHub deployment whose repository is bound to **that connection**, whose
  `owner/repo` matches the payload, and whose external id is the payload's `deployment.id`. The
  payload's state is never used. It never creates, promotes or changes a deployment. Duplicates
  are no-ops (delivery recorded once); out-of-order deliveries only prompt another read.
- `auth.claim_deployment_status_reads` (cross-tenant definer, FOR UPDATE SKIP LOCKED, claim
  token, safe in every API process) first adds a row for every in-progress GitHub deployment
  started within the last 7 days (the bounded catch-up), then leases due rows, prompted first.
- `DeploymentStatusReconciler` (every 15 s) runs, per claim and as the tenant's service
  principal, the existing `ReleasesService.refresh`: read GitHub's status list, then the locked
  finish path finishes the deployment only for a terminal GitHub state. Concurrent manual refresh
  and reconciler reads therefore give one terminal transition and one outcome event; the second
  reader sees "already finished". Audits name the actor `service` (`ReleaseCtx.actorType`).
- Results: unfinished or empty history → read again after 2 minutes; a failure (timeout, 5xx,
  refusal) is recorded with its detail and retried after 1 minute doubling per consecutive
  failure, at most an hour; a delivery that arrives during a read, or during a back-off, makes
  the next read due at once. Deployments older than the window are read only when prompted or by
  a person.
- The trace carries `statusReads`, shown in the deployment's details as the last read, why it
  ran, the next read and any retryable failure.

### 2. `staging_invalidated` work-queue items

- `stagingInvalidation(d)` names one invalidation of a promoted production deployment's bound
  staging evidence as a key `<staging id>:check|withdrawal|status:<ref>`: a later deciding staging
  check (a correction or a newer observation), the latest withdrawn link the bound check relied
  on, or the staging deployment no longer being live. It is built on the same
  `staging_verified_check` decision as promotion. A later change is a new key.
- A production check may name the key it addresses (`addressesStagingInvalidation`, new nullable
  column on the immutable `deployment_verifications`). The API accepts only the **current** key,
  evaluated under the staging deployment's verification lock, so a check cannot acknowledge an
  invalidation that had not happened, and a prior check never covers a later one. A database
  trigger refuses a key of another staging deployment than the one the deployment is bound to.
- The work queue shows the live production deployment of each application (its latest succeeded
  one) whose current invalidation no production check addresses, as `staging_invalidated`,
  routed exactly like `verification_due` (on-call person while an active member with
  `signal.write`, else admins and owners). It names the release, the original staging check and
  the reason, links to the production verification action and (`evidenceLink`) the staging
  deployment's checks. It closes when the release is superseded or the invalidation is addressed.
  Nothing is stored for the item; neither it nor its resolution changes deployment status.
- The trace keeps the promotion evidence (staging deployment and check) as recorded, adds the
  `invalidation` (cause, reason, since, deciding check, addressing check) and shows production
  checks separately, marking which invalidation each addresses.

## Consequences

- A tracked GitHub deployment reaches its outcome and frees the lane without a browser action,
  within a pass of a delivery, or within the catch-up interval when deliveries are lost.
- The reconciler reads GitHub at most once per in-progress deployment per 2 minutes (plus
  prompts). GitHub's state is still the only source of a GitHub deployment's outcome.
- Not pushed: `staging_invalidated` has no browser-push kind yet.
