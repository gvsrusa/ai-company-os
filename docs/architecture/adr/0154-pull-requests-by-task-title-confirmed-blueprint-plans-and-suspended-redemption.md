# ADR-0154: Pull requests by task title, confirmed blueprint plans, and suspended-member redemption

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api, contracts, database, web
- **Amends:** ADR-0115 (pull request search), ADR-0042 (blueprints), ADR-0150 (invitation
  redemption audit); `auth.redeem_invitation` of migration 0006
- **Requirements:** ORG-001, ORG-006, NFR-002 (tenant isolation)

## Context

1. A founder remembers "the invoice rounding fix" long after the PR number. Pull request search
   (ADR-0115) returned nothing unless the query was an id or a PR reference, although its query
   already joined the task.
2. The blueprint page previewed with `allowWeakerPolicies: false` and offered **Also apply weaker
   policies** only at submission, and the service recomputed the plan against current data. A
   founder could confirm a different set of changes from the one shown.
3. A suspended member could redeem a valid invitation: the response was success, the membership
   stayed suspended, the single-use link was consumed, and no audit was written (the API cannot
   write under that membership). The intended teammate then needed a new link.

## Decision

### Pull requests by the work they delivered

- With `kind=pull_request`, text that is not an identifier or PR reference matches the stored
  title of the task each tracked pull request delivers (`tasks.title ILIKE`, LIKE metacharacters
  escaped). Ranking: exact → prefix → contains, then `observed_at` desc, then id desc; the tenant
  filter and the optional `projectId` (task's project) are in the WHERE, before ranking, LIMIT and
  OFFSET. A task with several pull requests lists each. The cursor stays bound to kind, text and
  project.
- `SearchPullRequest.matchedOn` (`reference` | `task_title`) labels what found the row; text
  matches have `identifier: null` and a title-tier `match`. Mixed search (no kind) is unchanged:
  pull requests are found only by exact reference there.
- Nothing is read from GitHub; the stored state and `observedAt` are shown as before, also for a
  repository whose connection is gone.
- The palette gains a **Pull requests** mode (with an optional project) showing
  `owner/repo#n: task title` and company, project, recorded state and read age, plus "Matched
  task title".

### Apply exactly the previewed blueprint plan

- `BlueprintPlan` gains `allowWeakerPolicies` and `planDigest`: sha256 of canonical JSON of
  `{v:1, tenantId, companyId, versionId, versionDigest, allowWeakerPolicies, items}`, where items
  are each planned item's kind, key, action, existing id and detail, computed before anything is
  created. The version content is immutable and digested, so created values are bound through
  `versionDigest`; `kept` and `present` states and weakenings are bound through the items.
- `BlueprintApply.planDigest` is required unless `dryRun` (Zod refine, 400
  `validation_failed`). The apply recomputes the plan inside its transaction, after the existing
  per-company advisory lock and with `FOR UPDATE` on the policy rows it reads, and compares
  digests before the conflict check. A mismatch is 409 `blueprint_plan_changed`, nothing
  written. Another company, version or policy choice changes the digest the same way.
- A write that still collides with a concurrent change (a policy row or slug created after the
  plan was read, i.e. a unique violation) is converted to the same 409; the transaction rolls
  back everything the apply had written. Two applies of one confirmed plan serialize on the lock;
  the second sees a different plan (everything present) and is refused, so one application is
  recorded.
- An unrelated company edit (another department, a policy for an action the blueprint does not
  carry) leaves the items, and so the digest, unchanged.
- Web: **Include weaker policies** is part of the preview form (`?weaker=1`); the apply form
  carries the preview's `planDigest` and policy choice as hidden fields. On
  `blueprint_plan_changed` the action re-runs the dry run, lists what changed against the
  previewed items, and revalidates the page so the refreshed plan (and its digest) is the one the
  next **Apply this plan** confirms. Dry runs still write nothing, including no application row.

### Suspended members cannot consume an invitation

- Migration 0137 replaces `auth.redeem_invitation` (same signature, owner and grants). After
  locking the open invitation `FOR UPDATE`, it takes the tenant's membership-change advisory lock
  (as `auth.suspend_member` / `auth.reinstate_member`), then the caller's membership row
  `FOR UPDATE`. No membership: insert it active (a concurrent insert is waited for and re-read
  locked). An existing active membership keeps its role. Any other state returns NULL before
  `redeemed_by`/`redeemed_at` are set.
- The API answers NULL with the same 404 `not_found` as an invalid code. No `invitation.redeemed`
  audit or `InvitationRedeemed` event is written; the invitation stays on the open list.
- Lock order (invitation → advisory → membership) is compatible with revoke (invitation only) and
  suspension (advisory → membership), so races have one winner without deadlock.

## Consequences

- API clients that applied blueprints without a dry run must now confirm a `planDigest`.
- A suspended member's link attempt is indistinguishable from an invalid code; owners reinstate
  them through ADR-0101 instead.
- Tests: `integration/pull-request-task-title-search.api.test.ts`,
  `integration/blueprint-confirmed-plan.api.test.ts`,
  `integration/invitation-suspended-redeem.api.test.ts`; updated
  `integration/blueprints-trackers.api.test.ts` and `integration/invitations-outstanding.api.test.ts`
  (the test expecting suspended redemption to succeed was replaced).
