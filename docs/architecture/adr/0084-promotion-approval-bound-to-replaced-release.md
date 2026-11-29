# ADR-0084: A promotion approval names the release it replaces; only a complete, unique lookup is adopted

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, database, integrations, contracts, web
- **Amends:** ADR-0038 (deployments and promotion), ADR-0076 (recovery rollback), ADR-0078
  (paged deployment lookup)
- **Requirements:** OPS-003, LIF-009

## Context

1. **An approval outlived the release transition it reviewed.** A founder approves release B
   while A is live, ships hotfix C, then executes the still-open approval for B. The approval
   binds B's application, environment, revision and artifact, and promotion checks that no other
   deployment is in progress. Once C has finished, every check passes, and B replaces C although
   nobody reviewed C → B. Only rollbacks had a "still live" guard (ADR-0076). Nothing serialized
   a promotion against a completion in the same environment either: two transactions could each
   read the other's old state.
2. **A partial lookup was adopted.** ADR-0078 lets a retried promotion adopt the GitHub
   deployment an earlier attempt created. The adapter returned `found` as soon as one exact match
   was read, even if a later page failed. Promotion then attached that external id and followed
   its status, although an unread page could hold a second deployment carrying the same platform
   id.

## Decision

### 1. The approval target binds the live predecessor

- `DeploymentPromoteTarget.replaces` is the deployment live in the target's application and
  environment when the approval is requested: `{ deploymentId, revision }`, or `null` for an
  explicit first launch. "Live" is the latest `succeeded` deployment by finish time (as the
  release overview reads it). The binding is part of the digest.
- Identity is the deployment id, not the revision, so a redeployment of the same SHA is an
  intervening release.
- The title shows the transition (`…, replacing <A>` / `…, first launch`); the approval page shows
  **A → B** and, when something else is live now, a warning naming **C → B** and asking for a new
  approval. `GET /v1/deployments/{id}/live-release` (catalog.read, tenant RLS) returns what a
  promotion would replace now.
- Deciding (`beforeApprove`) and executing both re-check it. When the bound release is not the
  live one, approving answers 409 `release_predecessor_stale` (the request stays pending), and
  executing closes the request as failed with the same code. Nothing is written and nothing is
  sent to GitHub; a fresh request binds the current live release.
- Legacy approvals without `replaces`: a production one needs a fresh review (same code, on
  decision and execution). Other gated environments keep the previous rule.
- A staging release, or a release of another application, never changes the binding.

### 2. One release lane per application and environment (migration 0071)

- Trigger `deployments_0_live_lane` (BEFORE UPDATE OF status, named to fire before the other
  deployment guards) takes `pg_advisory_xact_lock(hashtextextended('deployment-live:<app>:<env>',
0))` on every status change into `approved`, `succeeded` or `rolled_back`, or out of
  `succeeded`. Every path that changes what is live (GitHub refresh, reported outcome, a rollback
  marking what it replaced, another promotion) therefore serializes in the database.
- Promotion takes the same lock first, with `pg_try_advisory_xact_lock`, before it reads the live
  deployment, the rollback guard or in-progress deployments, and before any GitHub call. A lane
  held by another change answers 409 `conflict` (try again); the approval stays approved.
- The trigger also refuses `requested → approved` when the approval's `replaces` is not the live
  deployment, or when a production approval has no `replaces`, so the API is not the only check.

### 3. Only a complete, unique lookup attaches an external id

- The adapter's lookup gains `candidate`: one exact match was read, but the listing is incomplete
  (a later page failed, was malformed, repeated, or the budget ran out). `found` now requires the
  complete listing.
- Promotion treats `candidate` as not ready (503 `not_ready`): it names the candidate GitHub
  deployment id and the reason, creates nothing, attaches nothing, and the deployment stays
  `requested`. A retry only reads again before deciding.
- A conflict already read (a mismatching record or a second match) still decides on a partial
  read; on a complete read, duplicates are reported with every id for reconciliation (409).
- Only complete absence still permits a create (ADR-0078).

## Consequences

- An approval of B approved over A cannot ship over C; the founder sees C → B and reviews again.
- Open production approvals requested before this change need a fresh request.
- A promotion can be refused for a moment while a completion in the same lane commits; retrying
  is safe.
- A flaky GitHub listing delays adoption of a lost create instead of guessing.

## Tests

- `tests/integration/promotion-replaces-live.api.test.ts`: two first-launch approvals; approve
  B, finish C, execute B (stale, zero provider writes, C live); same-SHA redeploy; a pending
  decision refused; staging and another application leave the approval usable; an uncommitted
  completion holds the lane (409, then stale); legacy production approval; database refusals;
  live-release tenant isolation; a candidate on page one with page two failing (no create, no
  external id, still requested), a duplicate revealed on retry (409 with both ids), unique
  adoption exactly once, and a complete empty listing creating once.
- `packages/integrations/src/integrations.test.ts`: the adapter's `candidate` outcome.
