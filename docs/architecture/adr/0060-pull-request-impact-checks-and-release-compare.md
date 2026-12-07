# ADR-0060: Pull request impact checks and release comparison

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, database, contracts, integrations, web
- **Requirements:** LIF-006 (change impact), LIF-011 (change simulation), LIF-009 (release
  trace), INT-003 (provider-neutral repository), NFR-002 (tenant isolation)

## Context

Change impact (ADR-0026 era, `ImpactService`) answered "what does this candidate contract break"
only when a person pasted a candidate. A pull request that edits a registered contract file was
not checked against its consumers until someone proposed a version. Separately, the deployment
trace matched pull requests to a revision only when the revision _was_ their head or merge commit;
nobody could see what a release candidate adds over the live deployment.

## Decision

1. **Impact checks (migration 0047).** `POST /v1/pull-requests/:id/impact-checks`
   `{expectedHeadSha}` (task.write; 412 when the head moved) reads, for every interface of the
   pull request's application whose registered source is in the pull request's repository (at
   most 25), the spec file at the pull request head through `RepositoryService.getFile`, and
   runs the existing read-only `ImpactService.simulate` against the latest published version.
   The consumer definition is shared (`knownConsumerEdges`), so proposals, simulations and
   checks agree on who is a consumer.
2. **Never "compatible" by default.** A missing (deleted or moved), oversized, unreadable,
   unparseable or invalid spec, or an interface with nothing published, is recorded as
   `unknown` with the reason; the check is then `partial`. A provider outage (transient) records
   nothing and answers 503, so an outage is never stored as an outcome.
3. **Record.** `pull_request_impact_checks` keeps one immutable row per check: head sha, status,
   worst compatibility, per-interface results (baseline version and digest, candidate digest,
   findings, registered consumers), affected environments and the coverage note. ENABLE + FORCE
   RLS on `auth.current_tenant_id()` and `auth.is_active_member()`; insert only as oneself;
   composite `(tenant_id, company_id, …)` foreign keys to the pull request and application;
   updates and deletes are refused by trigger.
4. **Staleness is computed, not stored.** `GET …/impact-checks/latest` marks the latest check
   stale when the pull request head changed, an interface has a newer published version, or the
   set of interfaces with a source in the repository changed.
5. **Release comparison.** `GET /v1/deployments/:id/compare?baseDeploymentId=` (catalog.read)
   compares a deployment with a base: the named one (same application, otherwise 422
   `not_comparable`) or the live (last succeeded) deployment of the same application and
   environment. `RepositoryService.compareCommits` (capability `compare`: GitHub compare API,
   paged, at most 250 commits; local git via `rev-list`/`merge-base`) supplies the range.
   Pull requests are listed only when their recorded head or merge commit is exactly one of the
   listed commits. Coverage flags are explicit: `noBase`, `differentRepositories`,
   `providerUnavailable` (range and pull requests are `unknown`, never empty), `truncated`,
   `divergentHistory` (the base has commits the head lacks).

## Consequences

- Merge decisions can see registered consumers of a contract change before a version is
  proposed; the check is advisory and does not gate merging.
- Interfaces whose source lives in another repository than the pull request are not checked;
  the coverage note says so.
- Containment of pull requests whose commits were squashed away (neither head nor merge commit
  in the range) is not inferred.
