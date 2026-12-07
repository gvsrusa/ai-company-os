# ADR-0075: One merge target for people and agents, and revoking an outstanding approval

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, worker, database, contracts, web
- **Requirements:** OPS-003 / ORG-005 (gated actions), LIF-006 (change impact), NFR-002
  (tenant isolation)
- **Amends:** ADR-0033 (gated actions), ADR-0063 (contract evidence before merge)

## Context

1. The API binds contract evidence (ADR-0063) when a person asks for a `pull_request.merge`.
   The worker's `request_pull_request_merge` tool built its own target without that binding,
   so with the repository policy on, an agent's request reached the founder and could never
   pass a decision or execution (`contract_evidence_required`, final).
2. The target names the destination branch, but the executor compared only the live head. A
   pull request retargeted on GitHub at the same head would be merged into a branch nobody
   approved; GitHub's merge precondition (`sha`) covers the head only.
3. The status machine (migrations 0013/0014) already allows `pending → revoked` and
   `approved → revoked`, but nothing exposed it. A founder who approved a release or an
   external write and then found a problem could only wait for expiry.

## Decision

1. **One builder.** `buildMergeTarget` (`@aicos/database`, `merge-target.ts`) builds the
   `pull_request.merge` target for both the API (as the member) and the worker (as its run):
   open state, head, destination branch, and, when the repository requires it, the binding of
   the latest impact check that still holds. The snapshot, digest and stale-reason logic
   moved there from the API (`contract-evidence.ts` and `impact.service.ts` now import it), so
   decisions and execution re-check exactly what was bound. Equal inputs give an equal target
   and target digest, whoever asks.
2. **Refuse unusable requests before enqueuing.** A missing or stale impact check makes the
   worker tool fail with the stable code and the reason (`contract_evidence_required: …`,
   `contract_evidence_stale: …`); nothing is inserted and nothing reaches GitHub. The API
   returns the same codes (409) as before.
3. **Worker reads (migration 0061).** Run-bound `SELECT` policies for the three tables the
   builder reads that the worker could not: `repository_merge_policies` and `dependency_edges`
   (the run's company) and `pull_request_impact_checks` (pull requests of the run's task).
   Read-only; the worker still only inserts a pending request.
4. **Destination at execution.** The executor compares the base branch GitHub reports with the
   approved one, for an open pull request and in the already-merged recovery path, records the
   observed branch on the tracked pull request (`pull_requests.base_branch`, newly granted), and
   fails the request without a merge call when they differ. **Documented race:** a retarget
   between that read and the merge call is not covered by GitHub's merge precondition; closing
   it would need branch protection on the destination.
5. **Revocation.** `POST /v1/approval-requests/:id/revoke` with `{reason}` (strict, 1–2000)
   and If-Match; action `approval.revoke` (owners and admins). It takes the request row lock
   **waiting** (`lock_timeout` 30 s), the lock an execution holds while its effect runs:
   - revocation first: the request becomes `revoked`; a concurrent execution finds the lock
     taken (409) or, afterwards, a revoked request (412/409). No provider call is made.
   - execution first: the revocation then sees the terminal state and answers 409 naming it
     (`already executed at …`, ETag of the current version); nothing changes.
     Stale version → 412; another tenant → 404; a lapsed request is expired instead.
     The database records `revoked_by`, `revoked_at` (database time) and `revoke_reason`; a check
     constraint ties them to the `revoked` status and a trigger admits the transition only for an
     active owner or admin acting as themselves. Audited as `approval_request.revoked`
     (`ApprovalRevoked` event, previous status and reason) and, for a refused attempt,
     `approval_request.revoke_refused` with the state found.
6. **Read model and UI.** `ApprovalRequest` gains `revocation {by, at, reason} | null` and
   `canRevoke`. The approval page offers "Revoke request" (a dialog with a required reason,
   destructive submit) while the request is open, and shows who revoked it, when and why.

## Consequences

- An agent's merge request is actionable under the same evidence rules as a person's; if no
  fresh check exists the agent is told why and can ask a person to run it.
- The worker can read registered dependency edges and impact checks of its own company/task.
  These contain catalog identifiers and compatibility results, no secrets.
- Revocation does not undo an effect that already happened; it only stops one that has not.
- Old `revoked` rows (none were ever written) are not validated against the new constraint
  (`NOT VALID`); closed rows cannot change.
