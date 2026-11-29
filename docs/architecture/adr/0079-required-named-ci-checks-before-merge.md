# ADR-0079: Required named CI checks per repository before merge

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** database, api, worker, integrations, contracts, web
- **Requirements:** INT-002 (GitHub pull requests and checks), OPS-003 / ORG-005 (gated
  actions), NFR-002 (tenant isolation)
- **Amends:** ADR-0071 (CI evidence at the reviewed revision), ADR-0075 (one merge target)

## Context

ADR-0071 records which check runs were observed at a head, and whether the read was complete.
It says nothing about which checks _should_ exist. A complete listing with a green lint run
looks green even if the integration suite never started. GitHub also lets any installed app
report a run under any name, so a name alone does not identify a producer. The shared
merge-target builder (ADR-0075) already binds contract evidence for both people's and agents'
merge requests, so it is where a CI rule belongs.

## Decision

1. **Policy (migration 0066).** `repository_check_policies` stores, per repository, a versioned
   list of `{name, appId, appSlug}` (at most 25). ENABLE + FORCE RLS: active members read it;
   owners and admins insert and update it as themselves (`updated_by = auth.current_user_id()`);
   the worker gets a run-bound read of its run's company (as for `repository_merge_policies` in
   0061). Composite `(tenant_id, company_id, repository_id)` FK to `repositories`.
   - `GET /v1/repositories/:id/required-checks` (`catalog.read`) returns the policy (ETag) and
     the check names observed on the repository's tracked pull requests, with their producing
     app.
   - `PUT …/required-checks` (`policy.manage`, If-Match, `"0"` while none is stored) accepts
     only observed checks. A name that several apps report must name the app. Stale version → 412. Audited as `repository.required_checks_updated`.
   - No row or an empty list means no requirement, so current behaviour is preserved.
2. **Producer identity.** `getChecks` now keeps each run's `app {id, slug}` and its
   `startedAt` and `completedAt`. These are stored with the pull request's read and exposed on
   `CheckRun` as optional fields. A requirement with an app id matches only that app's runs.
   Without one, runs from more than one app under the name make the requirement `ambiguous`.
3. **Evaluation (`packages/database/src/required-checks.ts`).** One pure evaluator is shared by
   the builder, decisions and execution.
   - Only runs with a provider id count.
   - The newest matching run decides, ordered by start time and then run id. So a newer
     pending or failed rerun outranks an older success.
   - A requirement passes only when that run is `completed` with conclusion `success`.
     `skipped`, `neutral` and the other conclusions do not pass.
   - The read must be a `complete` read of exactly the head under review. A partial read can
     report an observed failure but never a success.
4. **Builder (both request paths).** When the policy is non-empty, `buildMergeTarget` judges the
   pull request's last stored read. If any requirement is unmet, it refuses with
   `required_checks_unmet` (409; the worker tool throws `required_checks_unmet: …`) and names
   each requirement and why. Otherwise the target binds `requiredChecks {policyVersion,
policyDigest, runs[{name, appId, checkRunId}]}`. Equal inputs give equal targets and
   digests, whoever asks. Contract evidence (ADR-0063) stays an independent gate in the same
   builder.
5. **Decision.** `beforeApprove` re-checks against the stored read. The checks are stale
   (`required_checks_stale`) when:
   - the policy version or digest changed;
   - the request was raised without a binding that is now required;
   - the read is of another head;
   - a bound run is no longer the newest matching passing run.

   An incomplete read gives `required_checks_unmet`.

6. **Execution.** Before any provider call, the executor checks the policy and binding. An
   edited policy fails the request at this point with zero GitHub calls. After the head and
   destination checks, and only before a real merge call, it reads the approved head's checks
   **fresh from GitHub** and re-judges them:
   - a newer run, a missing or failed check, or another head fails the request with
     `required_checks_stale` (final);
   - a partial read leaves the request approved (`required_checks_unmet`, try again).

   A blocked execution never calls merge. The already-merged recovery path (ADR-0075) does not
   merge, so it is not gated.

7. **Read model and UI.** `GET /v1/approval-requests/:id/required-checks` (`approval.read`)
   returns each requirement, its producer, the result observed in the last read, and the bound
   run (`RequiredChecksState`). The approval page shows this as a table (phone: the producer
   folds under the name and the bound run is hidden). The application's repository list shows
   the policy. Owners and admins edit it in a dialog of observed checks, each pinned to the app
   that reported it.

## Consequences

- With a policy, a merge cannot be requested until CI has finished green at the head and the
  pull request has been refreshed. A rerun after approval needs a new request, even when it
  passed.
- Execution makes one extra check-run read (paged, bounded as in ADR-0071) when checks are
  required.
- Reads stored before this change carry no app identity, so a requirement pinned to an app is
  `missing` until the pull request is refreshed. Because the `ci_check` evidence digest covers
  the runs, the first refresh after upgrading records a new evidence record.
- **Documented race:** a run added between the fresh read and the merge call is not seen.
  GitHub branch protection with required status checks closes that gap on the provider side.

## Tests

- `packages/database/src/required-checks.test.ts`: app pinning, newest-run ordering, skipped,
  ambiguity, partial and other-head reads, and digest stability.
- `packages/integrations/src/integrations.test.ts`: app and time parsing, with malformed
  values dropped.
- `tests/integration/required-checks.api.test.ts` (real PostgreSQL and Keycloak, a GitHub
  stand-in, the worker role):
  - policy validation, roles (member 403), another tenant (404), 428 and stale-version 412,
    and RLS for the runtime and worker roles;
  - all checks passing on both request paths, with an identical target and a fresh read
    before the merge;
  - a missing check while unrelated CI is green, a same-name check from another app, and a
    skipped check (each refused on both paths, nothing enqueued, no merge);
  - partial pagination, both at the request and at execution (left approved, then executed);
  - a newer pending or failed rerun (execution failed, zero merges) and a rerun seen at the
    decision;
  - a changed head at the decision and at execution;
  - an edited policy after approval (failed with zero GitHub calls);
  - an empty policy, which keeps today's behaviour.
