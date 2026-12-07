# ADR-0087: Exact build artifacts in rollbacks, deployment requests and approvals

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, database, contracts, web
- **Amends:** ADR-0038 (builds and promotion), ADR-0076 (recovery from a failed check),
  ADR-0078 (rollback restores an exact deployment)
- **Requirements:** LIF-009, OPS-003

## Context

1. **A rebuilt commit could not be recovered from.** Two builds of one commit can produce
   different artifacts (a non-reproducible build). When the second went live and failed its
   post-release check, the recovery picker dropped every earlier deployment at the same revision,
   and naming the earlier deployment directly failed the request's, and the database's, "another
   revision" rule. The only artifact known to work could not be restored.
2. **Forward requests credited the newest matching build.** A deployment request resolved
   _application + revision + digest_ to the most recently finished matching build. Two
   reproducible builds have identical bytes but different evidence (run, attempt, repository). A
   founder who meant the older build got a deployment, approval and trace that credited the newer
   one, and nothing in the UI let them choose.
3. **Approvals bound only revision and digest.** Re-pointing a requested deployment at another
   build of identical revision and digest kept its approval valid.

## Decision

### 1. Rollback eligibility is "another artifact" (migration 0074)

- A rollback may restore an earlier deployment whose **revision or digest** differs from the
  live deployment it replaces. Identical revision and digest is refused: it would change nothing.
- One rule, everywhere: the recovery picker and restore candidates
  (`DeploymentVerificationService.rollbackTargets`), the failed-check rollback, the ordinary
  create/update path (`restoredDeployment`), and the database (`deployment_guard()` replaced: a
  rollback names a succeeded deployment of another artifact; the artifact it returns to, revision
  **and** digest, went live there no later than the deployment it replaces).
  `deployment_restore_guard` (0065) still pins the exact deployment, build, artifact and
  repository; the live-predecessor check and the release-lane lock are unchanged.
- Targets are one per recorded artifact (not per revision and digest), each with its build
  (`BuildIdentity`: build, artifact, repository, source, name, run, attempt, finish) and
  `sameRevision`. The recovery block carries `liveBuild`; restore candidates carry `replaces`.
  The rollback is derived entirely from the selected historical deployment.

### 2. Forward requests name the exact artifact

- `DeploymentCreate.artifactId` / `DeploymentUpdate.artifactId`: the API takes build, repository,
  revision and digest from that recorded artifact. It must be an output of a succeeded build of
  the application (another application's, or another tenant's invisible one: 400
  `validation_failed` on `artifactId`); revision or digest sent with it must match (400 on that
  field). Not with a rollback (400).
- Revision and digest alone keep working when exactly one succeeded build artifact matches. With
  several (also with tied finish times) the request is refused: **409 `artifact_ambiguous`**, the
  problem's `choices` listing each candidate (`ArtifactChoice`, at most 20). Nothing picks "the
  newest".
- The binding is the deployment row's `artifact_id`/`build_id`/`repository_id`; later imports do
  not change it. Staging promotion (ADR-0085) and the trace carry it unchanged. The
  verified-staging policy still applies to forward production requests, by artifact too.
- Web: each succeeded build's artifact has **Deploy this artifact** (environment choice; production
  only when the policy allows a direct forward release), sending only the artifact id.

### 3. Approvals bind the exact record

- New `deployment.promote` targets also store `artifactId`, `buildId`, `repositoryId`, and
  `replaces.artifactDigest` / `replaces.buildId`. Execution fails ("changed after approval") and
  the database refuses requested → approved when the deployment no longer carries exactly that
  record. Targets recorded earlier keep the revision-and-digest binding.
- The approval page shows both digests and builds; same-revision transitions say so. The title
  adds the replaced digest when the revisions are equal.

### Problem extension

`Problem.choices` (optional array) carries the records a request could mean; only
`artifact_ambiguous` uses it.

## Consequences

- A rebuilt-and-failed commit can be rolled back to its earlier, known-good artifact through the
  normal approval path; the identical artifact, staging-only and other-application targets, and
  an execution after another release went live are refused before any provider write.
- Clients that sent revision and digest for an artifact recorded by more than one build now get
  409 `artifact_ambiguous` instead of a silent choice; they resend with `artifactId`.
- Migration 0074 only replaces a function; existing rows are unaffected.

## Verification

`tests/integration/exact-artifact.api.test.ts` (both proofs, negative cases with zero GitHub
writes, database guard), with updated expectations in `rollback-pinning`, `releases`.
