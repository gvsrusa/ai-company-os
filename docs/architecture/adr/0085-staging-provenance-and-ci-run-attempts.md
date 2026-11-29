# ADR-0085: Promote the exact artifact verified in staging; keep GitHub Actions rerun attempts

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, database, integrations, contracts, web
- **Amends:** ADR-0038 (builds and promotion), ADR-0064 (post-release verification), ADR-0068
  (link withdrawal serialization)
- **Requirements:** LIF-009, OPS-003, NFR-010

## Context

1. **Staging evidence was not bound to what went to production.** The release flow resolves an
   artifact from a revision and digest, and the verification service separately knows whether a
   staging deployment passed its deciding post-release check. Nothing tied the two: two builds
   (A and B) of one revision both satisfy "a succeeded build at this revision", so a founder had
   to establish by hand that the production artifact was the one that passed staging, and a check
   corrected or a link withdrawn after approval changed nothing.
2. **CI history lost reruns.** Build sync keyed GitHub Actions builds on the run id and skipped a
   run once its build was terminal. GitHub lists only a run's latest attempt and the adapter
   dropped `run_attempt`, so a failed first attempt stayed the only build after a successful
   rerun. The adapter also read one page of at most 50 runs and turned a missing
   `workflow_runs` field into "no runs".

## Decision

### 1. Production from a verified staging deployment (migration 0072)

- `deployments.staging_deployment_id` and `staging_check_id` bind a forward production
  deployment to the staging deployment it promotes and that deployment's deciding check.
  Composite FKs (the check is a check of that deployment, same tenant and company); both or
  neither; only on a forward (non-rollback) production deployment; changed only while
  `requested`. The deployment carries exactly the staging deployment's repository, build,
  artifact, revision and digest (database guard `deployment_staging_guard`).
- `POST /v1/deployments/{id}/promote-verified-staging` ("Promote this verified staging
  deployment" on the staging trace) derives everything from the staging deployment and creates
  the production request (201). When one is already requested from it, that one is returned
  (200) and re-bound if the deciding check changed — a new review is then needed.
- One decision of "verified evidence now": `staging_verified_check(staging, lock)` — the staging
  deployment succeeded, its deciding check (the uncorrected check with the latest observation)
  is `verified` and does not rely on a withdrawn link. The API, the trace and the guard all use it.
- The `deployment.promote` target records `stagingEvidence: { deploymentId, checkId }`.
  Requesting, approving and executing refuse 409 `staging_evidence_stale` when the evidence no
  longer holds, the deciding check changed, or the approval names other evidence; the refusal
  happens before any provider call, and an executed approval that is refused is closed `failed`.
- Serialization: recording a check, withdrawing a link and evaluating staging evidence take one
  transaction-scoped advisory lock per verified deployment (`deployment_verification_lock`),
  always before ADR-0068's per-link lock. The promotion holds it until commit, so a racing
  withdrawal or correction is ordered entirely before (promotion refused) or after (promoted on
  evidence that held) it. The guard repeats the evaluation on `requested → approved`.
- `application_release_policies.require_verified_staging` (opt-in, versioned, owners/admins;
  `GET/PUT /v1/applications/{id}/release-policy`, If-Match `"0"` while none): a forward
  production release without staging evidence is refused (409 `staging_evidence_required`) when
  requested, approved or promoted, and by the guard. Recovery rollbacks keep their exact
  historical-production target (ADR-0078) and are not affected.

### 2. Every observed GitHub Actions attempt is a build (migration 0072)

- `builds.run_attempt`; imported runs are keyed by repository, run id and attempt (unique
  index). A rerun is a new build; earlier attempts keep their result, timestamps, id and any
  artifact or deployment reference. Builds move forward only; terminal history never changes.
- A build recorded before attempts (NULL) stays historical until GitHub's evidence identifies
  it: the same start time, or a first attempt when no start time contradicts it. Once set, the
  attempt never changes (guard). Concurrent syncs take a per-run lock and write attempts in one
  order.
- The adapter pages (100 per page, 5 pages per revision, 40 per sync, time-bounded) and reports
  per revision `complete`, `partial` (later page failed or inaccessible, repeated entry, malformed
  page or entry, budget) or `unavailable` (first page refused). The sync result is `none` only
  when every inspected revision was read completely; otherwise `incomplete`. Transient GitHub
  failures and credential refusals still fail the whole sync.
- `build_syncs` records each sync's inspected revisions and their coverage; the Releases tab
  shows the latest per repository and says that discovery is limited to the head and merge
  commits of the 20 most recently tracked pull requests.

## Consequences

- Production provenance is checkable end to end: deployment → staging deployment → deciding
  check, with the trace saying whether the evidence still holds.
- A correction or withdrawal after promotion does not undo it; the trace then says the evidence
  no longer holds.
- Earlier attempts of a run are not fetched (GitHub's per-attempt endpoint); only attempts the
  platform observed are recorded.
