# ADR-0063: Contract evidence before a protected pull request merge

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, database, contracts, web
- **Requirements:** LIF-006 (change impact), ORG-005 / OPS-003 (gated actions), NFR-002
  (tenant isolation)
- **Builds on:** ADR-0033 (gated actions), ADR-0060 (pull request impact checks)

## Context

ADR-0060 made impact checks advisory: a merge could be approved and executed while the pull
request broke a registered consumer, or while the check could not read the spec. Teams with
registered contracts want the merge gate to require that evidence, and to require a named person
to accept a breaking or unknown result explicitly.

## Decision

1. **Opt-in policy per repository (migration 0049).** `repository_merge_policies`
   (`require_contract_evidence`, versioned). `GET/PUT /v1/repositories/:id/merge-policy`;
   PUT needs `policy.manage` (owner/admin) and If-Match (`"0"` while none is stored), is
   audited (`repository.merge_policy_updated`), and refuses turning it on for a repository with
   no interface whose contract source is in it (409). ENABLE + FORCE RLS: active members read;
   owners/admins insert/update as themselves.
2. **Binding.** With the policy on, creating a `pull_request.merge` request requires the latest
   impact check to exist (`contract_evidence_required`) and still hold
   (`contract_evidence_stale`). The target gains `contractEvidence: {checkId, evidenceDigest}`
   where the digest covers the head, the interfaces with a source in the repository, each
   one's baseline version id and digest, and its registered direct consumers (application,
   environment, version). The target digest therefore binds the evidence. A non-clean check
   may be bound so the exception can be recorded before the decision.
3. **Re-check at decision and execution.** An approving decision and the merge executor
   recompute the same state in their transaction. Changed head, interfaces, baselines or
   consumers → 409 `contract_evidence_stale` (at execution the request becomes `failed`; a new
   request is needed). A bound check that is not clean (complete and compatible, or no
   interfaces) without an exception → 409 `contract_evidence_required` (at execution the request
   stays approved; record the exception and execute again). A request raised without evidence
   while the policy is now on fails the same way. Rejections are never blocked.
4. **Exceptions are separate from approval.** `contract_evidence_exceptions` holds one immutable
   row per check: reason (required), recorder (owner/admin, enforced by route, service and RLS),
   and the check's head and compatibility copied by a trigger, which also refuses clean checks.
   `POST /v1/pull-requests/:id/impact-checks/:checkId/exception` refuses a stale check, a clean
   one, or a second exception (409); audited as `pull_request.contract_exception_recorded`.
5. **Provider outage.** An impact check that hits a transient provider error records nothing
   (ADR-0060), so no clean evidence exists and the merge cannot be requested.
6. **Reads.** `GET /v1/pull-requests/:id/contract-evidence` (latest check) and
   `GET /v1/approval-requests/:id/contract-evidence` (bound check) return the state:
   `not_required | missing | stale | clean | exception_required | excepted`, the check summary,
   stale reasons, the exception, and whether the caller may record one.
7. **Policy off.** Nothing is bound or re-checked; merges behave as before.

## Consequences

- Impact-check staleness gains `consumers_changed`; an uncompared interface now records the
  baseline published when checked (it was null), so its check goes stale when that changes
  instead of being stale immediately.
- Evidence is only as complete as the registered catalog: consumers without a registered
  dependency, and interfaces whose source is in another repository, are not covered (the
  ADR-0060 coverage note applies).
- The GitHub head is still compared at execution (ADR-0033), which catches a force-push the
  tracked pull request has not yet recorded.
