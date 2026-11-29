# ADR-0078: Exact rollback target and a paged lookup before creating a GitHub deployment

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, database, integrations, contracts, web
- **Amends:** ADR-0038 (deployments and rollback), ADR-0076 (recovery rollback)
- **Builds on:** ADR-0071 (incomplete provider reads)
- **Requirements:** LIF-009, OPS-003, OPS-005

## Context

Two release-correctness gaps remained.

1. **A rollback could restore an artifact that never ran.** A rollback request named the live
   deployment it replaces (`rolls_back_deployment_id`) plus a revision and a digest. The API and
   the database checked, separately, that _some_ deployment at that revision once went live in
   the environment, and that _some_ succeeded build of that revision produced the digest. Two
   builds of one revision (A and B) satisfy both checks even when only A ever ran there, so a
   "rollback" could ship B for the first time. The generic edit (`PATCH /v1/deployments/{id}`)
   could also re-point any requested rollback, including one created from a failed check.
2. **A retried promotion could create a second GitHub deployment.** Before creating the GitHub
   deployment, a retry looks for one an earlier attempt created (its create response may have
   been lost). The adapter read only the first 30 deployments at that revision and environment,
   so a prior create on page two looked absent, and the retry created another — which a team
   whose pipeline deploys on the `deployment` event would run twice.

## Decision

### 1. A rollback names the exact deployment it restores (migration 0065)

- `deployments.restores_deployment_id` names the historical deployment a rollback returns to,
  separate from `rolls_back_deployment_id` (the live deployment being replaced). Composite FK
  `(tenant_id, company_id, restores_deployment_id)`; only a rollback may have one, and it is
  neither the rollback itself nor the deployment it replaces.
- Revision, digest, build, artifact and repository are **derived** from the restored deployment.
  The restored deployment is of the same application and environment, `succeeded` or
  `rolled_back`, finished no later than the deployment being replaced, at another revision.
  Another tenant's deployment is not visible (404); a staging deployment cannot be the target of
  a production rollback (409).
- API: `DeploymentCreate.restoresDeploymentId` (revision and digest then optional; if sent they
  must match). A client that sends only revision and digest resolves to the most recent earlier
  deployment that ran exactly that artifact there; no exact match is a 409 asking for
  `restoresDeploymentId`. The recovery rollback (ADR-0076) passes the chosen target's id.
- Edit: a rollback is re-pointed only by choosing another restored deployment
  (`DeploymentUpdate.restoresDeploymentId`, or revision+digest resolving exactly); an edit to an
  artifact that never ran there is refused, for generic and recovery rollbacks alike.
- Immutability: the choice changes only while the rollback is `requested`; from approval on it is
  fixed, as the artifact already was. An approval names revision and digest (ADR-0038), so a
  reselection to another artifact makes an earlier approval stop covering it.
- Legacy rows: the migration binds every existing rollback whose build and artifact match exactly
  one earlier deployment there. A requested rollback that stays unbound cannot be promoted (API
  409 before any provider call; the database refuses `requested → approved`) and cannot be
  re-pointed at an artifact until someone chooses the deployment it restores; its approval is
  left intact. `GET /v1/deployments/{id}/restore-candidates` lists the choices (the ADR-0076
  rollback targets of the replaced deployment) or says why there are none, and the deployment
  page offers the choice.
- The existing guard that the replaced deployment is still live is unchanged: a newer release
  going live makes an approved rollback moot, refused with zero provider writes.
- The database repeats every rule in `deployment_restore_guard` (BEFORE INSERT OR UPDATE), so the
  API is not the only check.

### 2. Paged, three-outcome lookup before a create

`GitHubRepositoryService.findPlatformDeployment(owner, repo, {sha, environment, platformId,
artifactDigest}, budget)` replaces `findDeployments`. It reads
`GET /repos/{o}/{r}/deployments?sha=&environment=&per_page=100&page=N` page by page within a
budget (10 pages, 20 s — ADR-0071's check-read budget) and returns:

- `found` — exactly one record carries the platform deployment id and matches repository
  (`repository_url`/`url` path), environment, revision and artifact digest;
- `absent` — the listing was read to its end (a short page) and none carries the id;
- `inconclusive` — a page failed or was malformed, the budget ran out, or a record appeared on two
  pages (the list shifted, so another may have been skipped);
- `conflict` — a record carrying the id differs in repository, environment, revision or digest, or
  several carry it.

Only `absent` permits `createDeployment`. `inconclusive` is a 503 (`not_ready`); the deployment
stays `requested` and nothing is written. `conflict` is a 409 naming the records to reconcile;
nothing is written. As in ADR-0071, a partial read never stands in for "everything else is
absent", but a matching record already seen still decides (a hidden duplicate beyond the budget
cannot cause a create either way). Bad credentials (401) still throw.

## Consequences

- A rollback's trace and audit name both deployments; promoting one ships exactly the artifact
  that ran before (same artifact id), never a sibling build of the revision.
- Old clients keep working where their revision and digest identify one earlier deployment; an
  ambiguous or never-run artifact now fails fast with an actionable 409.
- A repository with a very long deployment history at one revision and environment (over 1000
  records) gets a 503 rather than a possibly duplicate deployment; the operator reconciles or
  retries.

## Verification

- `tests/integration/rollback-pinning.api.test.ts`: two artifacts at one revision with only A in
  production — generic creation and recovery-rollback editing refuse B; staging and another
  tenant cannot supply the target; A promotes with its original artifact id; a newer live release
  invalidates an approved rollback with zero provider writes; an unbound legacy rollback needs
  reselection (API and database); a lost create response behind 130 newer records is found with
  exactly one create; page-two failure, a repeated page, budget exhaustion, a conflicting digest,
  duplicates and another repository create nothing; a complete listing without a match creates
  once.
- `tests/migrations/releases.test.ts`: the database refuses a rollback without its restored
  deployment.
- `packages/integrations/src/integrations.test.ts`: the adapter's four outcomes.
