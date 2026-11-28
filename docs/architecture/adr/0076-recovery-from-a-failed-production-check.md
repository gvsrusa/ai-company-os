# ADR-0076: Recovery from a failed production check

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, worker, database, contracts, web
- **Amends:** ADR-0072 (verification follow-up), ADR-0038 (rollback promotion)
- **Builds on:** ADR-0064 (post-release verification), ADR-0068 (withdrawing a link), ADR-0051
  (work queue), ADR-0058 (browser push)
- **Requirements:** LIF-009, OPS-002, OPS-003, OPS-004, OPS-005

## Context

ADR-0072 brings a live production deployment to the responsible person while its first check is
missing or its deciding check was invalidated. The moment someone records a _failed_ check, the
status is decided (`failed`) and the follow-up disappeared, which is exactly when the founder
must decide what to do: fix forward or roll back. Nothing recorded that decision either, so the
trace could not say whether anybody was on it.

## Decision

### 1. A failed deciding check is a follow-up episode

`verificationFollowUp` gains the reason `check_failed`: the live production deployment (same
choice as ADR-0072 §1) whose status, computed by `summarize`, is `failed`. The episode is
`verification:<deployment>:failed:<check>` — one per deciding failed check. A correction is its
own check: one that verifies ends the episode; one that fails again is a new episode. It stays a
`verification_due` queue item (same kind, same push opt-in "Production checks", same routing:
the application's on-call person while an active member with `signal.write`, otherwise admins
and owners), with link anchor `recovery` (`/t/<tenant>/d/<deployment>#recovery-h`), so the web
labels it "Production check failed" and the lock-screen text says "A production release failed
its post-release check in <company>." The kind is not split: whoever opted in to production
checks wants to hear that one failed, and the push CHECKs of migration 0058 stay as they are.

### 2. Two recovery actions, recorded on the check (migration 0062)

`deployment_check_responses` holds one immutable row per action on a failed check, with
composite `(tenant_id, company_id, …)` FKs to the check (and through it the deployment), the
task and the rollback deployment; ENABLE+FORCE RLS (`auth.current_tenant_id()` and
`auth.is_active_member()`; inserting as oneself); SELECT/INSERT only.

- `POST /v1/deployments/:deploymentId/checks/:checkId/remediation-tasks` `{taskId, note?}`
  (`signal.write`): links a task of the same company that is not cancelled. Once per task.
- `POST /v1/deployments/:deploymentId/checks/:checkId/rollbacks` `{targetDeploymentId, note?}`
  (`signal.write` and `catalog.write`): requests a rollback of this deployment to an earlier
  release offered in `recovery.rollbackTargets` — a deployment of the same application and
  environment that went live before it, at another revision — at that release's **exact
  revision and artifact digest** (the caller names the release, not a revision/digest pair). It
  goes through `ReleasesService.requestDeployment` with `rollsBackDeploymentId`, so the
  existing rollback rules and database guard apply. The deployment is locked, and the insert
  guard serialises responses per check: at most one rollback that is still open (requested,
  approved, in progress, succeeded) answers a check.

Both answer only the deciding failed check of a deployment that is `succeeded` (409 otherwise:
a corrected, verified or non-deciding check); a check of another deployment or another
tenant's deployment is 404; an auditor is 403; a task of another company or a target that is not
offered is 400 with the field named.

### 3. When the follow-up ends

Read live on every call, nothing stored besides the responses:

- **in hand** (no item): a linked task that is not cancelled, or a rollback past `requested`, or
  a requested rollback with a pending or approved, unexpired `deployment.promote` request;
- **rollback not yet approved** (item stays, detail says so): the only answer is a requested
  rollback nobody has asked to promote — asking is the next step, and the item would otherwise
  vanish with nothing moving;
- **needed** (item): nothing answers it, or every answer lapsed (task cancelled, rollback failed).

A newer release going live, or a rollback succeeding (the deployment becomes `rolled_back`),
ends it as in ADR-0072.

### 4. Promotion approval stays explicit; a moot rollback is refused

Requesting a rollback never raises, decides or executes an approval. In a gated environment the
rollback is promoted only through its own approved `deployment.promote` request (the trace's
recovery section offers "Request promotion approval", which is the existing request; someone
else decides it). At execution, `promoteDeployment` refuses a rollback whose target is no
longer `succeeded` or after which another deployment went live in that environment: nothing
changes, the deployment stays `requested`, and on the approval path the request is closed
`failed` with that reason. Migration 0062 adds the same rule as a trigger on the
`requested → approved` transition of a rollback (defense in depth).

### 5. Contracts and web

`DeploymentCheck.responses` lists each check's actions (`active` is false once one no longer
answers it); `DeploymentVerification.recovery` (null unless the deciding check failed on a
`succeeded` deployment) gives `state`, `reason`, `rollbackTargets`, `rollbackUnavailable` and up
to 50 `taskCandidates` (open tasks of the application's owning project and of linked change
records). The trace's verification section gains a "Recovery" block (`#recovery-h`): the state,
the actions recorded, "Link a remediation task", and "Request a rollback" behind a confirmation
that states the promotion still needs approval.

## Consequences

- A failed production check reaches its owner with two concrete next steps, and the trace shows
  who answered it and how.
- A rollback that sat waiting for approval while a fix went live cannot later take production
  back to the old release.
- The general rollback API still accepts another artifact at a previously deployed revision; only
  the recovery action pins the earlier release's artifact.
- Not covered: reminders, escalation beyond admins and owners, staging follow-ups, automatic
  rollback.
