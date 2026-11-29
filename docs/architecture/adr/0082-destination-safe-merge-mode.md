# ADR-0082: Destination-safe merge mode (complete on GitHub)

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** database, api, worker, integrations, contracts, web
- **Requirements:** INT-002 (GitHub pull requests and checks), OPS-003 / ORG-005 (gated
  actions), NFR-002 (tenant isolation)
- **Amends:** ADR-0075 (one merge target), ADR-0079 (required named CI checks)

## Context

The merge executor checks the live base branch (ADR-0075) and re-reads the required CI checks
at the approved head (ADR-0079) before it calls GitHub's merge API. GitHub's merge call
carries only a head-SHA precondition. A pull request can still be retargeted, or a new check
run can start, between those reads and the merge call. Adding one more read leaves the same
window. Both ADRs record this race. The GitHub connection also cannot read branch rules, so
the platform cannot tell whether GitHub itself enforces the checks on the destination.

## Decision

1. **Setting (migration 0069).** `repository_merge_modes` stores one versioned `mode` per
   repository: `direct` (today's behaviour: the platform merges) or `external` (a person
   completes the merge on GitHub). No row means `direct`, version 0. The table has
   ENABLE + FORCE RLS:
   - active members read it;
   - owners and admins insert and update it as themselves (`updated_by = auth.current_user_id()`);
   - the worker gets a run-bound read of its run's company, as in 0066.

   It has a composite `(tenant_id, company_id, repository_id)` FK to `repositories`.
   - `GET /v1/repositories/:id/merge-mode` (`catalog.read`, ETag) also reports
     `providerCiEnforcement: "unknown"`.
   - `PUT …/merge-mode` (`policy.manage`, If-Match, `"0"` while none is stored). A stale
     version gets 412. Audited as `repository.merge_mode_updated`. It revokes, as the caller,
     every open (pending or approved) `pull_request.merge` request of the repository bound to
     another mode or version. Each revocation is audited as `approval_request.revoked`, with
     the cause, and the ids are returned in `invalidatedRequestIds`.

2. **Binding (both request paths).** The shared builder (`buildMergeTarget`, ADR-0075) binds
   `mergeMode {mode, version}` when a mode is stored. People's and agents' requests therefore
   carry the same target and digest. Without a stored mode the target is unchanged, so earlier
   requests and digests stay valid. A target without the field means `direct`, version 0.
3. **Invalidation.** `verifyMergeMode` compares the bound mode and version with the current
   ones. A difference is final (`merge_mode_changed`, 409):
   - at the decision (`beforeApprove`);
   - at execution, before any GitHub call (the request fails).

   This also catches a request built just before a change committed, which the PUT's
   revocation cannot see. Lock order: an execution holds the request row lock and then a
   shared, transaction-scoped advisory lock on the repository's mode while it talks to GitHub.
   The PUT locks the open request rows first and then takes the advisory lock exclusively. A
   mode change therefore waits for a running merge, the next execution sees the new mode, and
   the two never deadlock. Advisory locks need no table privilege, so a member who executes
   their own request takes the lock too.

4. **External completion.** In `external` mode the executor makes **zero merge writes**. It
   performs one `GET pulls/:n` and then:
   - **Open**, at the approved head and destination: the request stays approved
     (`external_merge_pending`, 409) and nothing is recorded.
   - **Closed without merging:** the request fails with `pull_request_closed_unmerged`. This
     differs from a merge: there is no result and the tracked pull request stays open until
     refreshed.
   - **Another head, open or merged:** the request fails. An approval is never completed for
     an unapproved head.
   - **Another base branch, open or merged** (a retarget at the same head): the request fails,
     and the tracked base branch is updated.
   - **Merged at exactly the approved head into exactly the approved branch:** executed. The
     result keeps two records apart:
     - who approved (`approvedBy`, the counting approvers under the request's policy version);
     - what GitHub reported (`github {state, headSha, baseBranch, mergedAt, mergedBy,
mergeCommitSha, observedAt}`).

     `mergedBy` is a login validated against GitHub's login syntax, otherwise omitted. The
     evidence origin is `github:pulls/observed-merge`.

   When checks are bound, the head's check runs are read once more and recorded as a fact in
   `requiredChecksAtObservation` (`met`, `unmet`, `stale` or `not_read`). This read never
   decides the outcome, because the merge already happened on GitHub. A transient GitHub
   failure (for example a lost response) returns 503 and leaves the request approved. A replay
   of an executed request returns the recorded result without calling GitHub, so the merge is
   observed once.

5. **Read model and UI.** `GET /v1/approval-requests/:id/merge-completion` (`approval.read`)
   returns:
   - the bound and current mode, and whether they still match (`current` or `stale`);
   - the repository, pull request, head and base;
   - the bound named checks with their runs;
   - the GitHub URL;
   - `providerCiEnforcement: "unknown"`.

   In external mode the approval page shows these facts and the GitHub link, and the execute
   control becomes **Record GitHub merge**. An executed request shows "Approved by" and
   "GitHub reported" as separate rows. The application's repository list shows the mode and
   "Provider-side CI enforcement: unknown". Owners and admins switch the mode with a
   confirmation that says open requests are revoked.

## Consequences

- A small team can run protected repositories without the platform ever writing a merge. The
  retarget and new-run races of ADR-0075 and ADR-0079 can then no longer cause a platform
  merge to the wrong destination or with unseen CI.
- The platform does not claim that a GitHub rule pins the exact approved check run. Whether
  GitHub enforces checks on the destination stays `unknown` until a connection can read
  branch rules.
- Changing the mode revokes every open merge request of the repository, so they must be
  raised again.
- `direct` mode is unchanged, including its documented race.

## Tests

- `tests/integration/merge-mode.api.test.ts` (real PostgreSQL and Keycloak, a GitHub stand-in
  that records every call, and the worker role as its run):
  - setting validation, roles (member 403), another tenant (404), 428 and stale-version 412,
    audit, and RLS for the runtime, member and worker roles;
  - an identical target for a person's and an agent's request, and the completion read model,
    which is tenant-scoped;
  - on both request paths: an open pull request stays approved; a merge on GitHub is recorded
    once, with approvers and GitHub's report kept apart; a replay makes no second observation;
  - on both request paths: a retarget at the same head, open or merged, is refused;
  - on both request paths: a merge at another head is refused;
  - on both request paths: a closed, unmerged pull request is refused and stays
    distinguishable from a merge;
  - on both request paths: a lost GitHub response leaves the request approved and the retry
    records one observation;
  - a rerun after the final read (recorded as `stale`, no merge call);
  - a mode change after approval revokes direct-merge approvals on both paths;
  - a request that escaped revocation is refused at the decision and at execution with zero
    GitHub calls;
  - `direct` mode still merges.

  Every external-mode case asserts zero platform merge calls.

- `packages/integrations/src/integrations.test.ts`: `mergedBy` parsing (bot logins accepted;
  malformed, missing or unmerged values omitted).
