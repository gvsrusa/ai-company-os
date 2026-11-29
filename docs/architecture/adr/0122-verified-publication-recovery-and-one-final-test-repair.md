# ADR-0122: Verified publication recovery and one repair of a failing final test

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** worker, integrations, api, contracts, database, web
- **Amends:** ADR-0074 (test profiles and pre-publication reports), ADR-0092 (effect fence),
  ADR-0046 (private pool jobs), NFR-003 publication idempotency
- **Requirements:** LIF-003, RUN-005, RUN-012, NFR-003, SEC-008 (untrusted tool output)

## Context

1. **Recovered publications were not verified.** A publication retried after a lost
   acknowledgement looked up an earlier attempt by branch name. `commitToNewBranch` reused any
   existing branch tip, and the GitHub adapter took the first pull request of any state for that
   head branch. Branch names used eight characters of the run id. A moved branch, an extra file, a
   retargeted or closed pull request, or another run with the same prefix could attach the
   sandbox result of one revision to different code.
2. **Transient provider failures were not retried.** The worker rethrew a transient
   `ProviderError` as is. Temporal names a plain error by its class, and `ProviderError` is a
   non-retryable type of the workflow. A pool's retryable `ProviderError` job failure kept that
   type. So the lost acknowledgement that recovery exists for failed the run instead.
3. **A failing final test became a draft.** The worker runs the profile's tests before it
   publishes. An assertion failure found there became a draft pull request. The founder then had
   to ask for rework on a failure the agent had never seen.

## Decision

### 1. Verified publication (`apps/worker/src/publication.ts`, both worker paths)

- **Branch names.** New runs publish on `aicos/run-<full run id>`. `WORKSPACE_PREPARED` records
  the branch. A run prepared before this change records none, so it keeps publishing on the
  original eight-character branch. The pool contract accepts both forms.
- **Branch check.** The adapter computes the expected tree: the base commit's tree plus the
  run's changes (`treeWithChanges`, `POST git/trees`). Trees are content-addressed and this call
  moves no branch. An existing branch is used only when its commit has exactly one parent, the
  expected base, and its tree is the expected tree (`getBranchCommit`). If a concurrent attempt
  creates the branch first (`422` on create), the branch is re-read and verified. It is never
  overwritten.
- **Pull request check.** The adapter lists every pull request for `owner:branch`
  (`listBranchPullRequests`). It drops entries for another head branch or another head
  repository. One of them is recovered only when all of these hold:
  - it is in the run's repository;
  - it is not closed;
  - it targets the destination branch;
  - its head is the verified commit.

  A merged one that meets these is recovered. Only when the list is empty is a pull request
  opened. If one appears concurrently (`422`), the list is read again and checked. A newly
  opened pull request is checked the same way.

- **Conflict.** Any mismatch is a conflict with an explicit kind:
  - `branch_other_parent`
  - `branch_other_tree`
  - `pull_request_head_moved` (pushed or force-pushed)
  - `pull_request_retargeted`
  - `pull_request_closed`
  - `pull_request_other_repository`

  The worker records `PUBLICATION_CONFLICT` with the branch, the expected base, tree and
  destination, and the observed branch commit, tree, parents and pull request. It records no
  pull request row and no evidence. The run ends `failed` with
  `PublicationConflict: publication_conflict: …`, which is not retried. The run inspector shows
  the observed branch and pull request.

- **Pools.** The pool verifies with its own token and returns `published`, which now also
  carries `treeSha`, `revision` and `recovered`, or `conflict`. The platform keeps re-validating:
  - the pull request URL;
  - the tested workspace revision, which must equal the one computed from the run's recorded
    writes;
  - its own test report.

  An older pool that sends no `treeSha` is still recorded, with `publicationVerified: false` in
  the evidence.

- **Retries.** A transient provider failure is rethrown as the retryable `ProviderUnavailable`,
  on the platform and for a pool job the pool called retryable, so a lost acknowledgement is
  actually retried.
- **Binding.** Every pre-publication report carries the workspace `revision` it tested: a
  digest of the base commit and of each changed path's content. `PR_OPENED` and the evidence
  carry the revision and the pull request's `treeSha`.

### 2. One repair of a failing final test

- **The option.** `RunStart.testRepair` (default false) is chosen in the Start a run dialog. It
  is pinned on the run at authorization: migration 0109 adds `agent_runs.test_repair`. Neither
  role has an UPDATE grant on it. A CHECK requires a test profile. It is also recorded in
  `RUN_QUEUED` and the audit metadata. A task without a repository, or an employee without
  workspace tools, gets `409 test_repair_unavailable`. Run intents and plan launches do not set
  it.
- **When a repair is offered.** The workflow passes `repair` to the publication only when all of
  these hold:
  - the run's repair has not been used;
  - a model step and a tool call remain;
  - the patch `final-test-repair-v1` is active.
- **Which reports qualify.** The activity offers a repair only for an actual test failure: a
  complete summary with at least one failed test, no timeout, and output to learn from. Missing
  dependencies, an unsupported runner, zero tests, an unreadable report and a timeout keep their
  outcomes and publish as before. The database also refuses a second offer: an existing
  `TEST_REPAIR_REQUESTED` event means no repair.
- **The offer.** The activity records `SANDBOX_EXECUTED` (`repair: "offered"`, with the
  revision) and `TEST_REPAIR_REQUESTED` (revision, report, log artifact), and publishes nothing.
  The workflow appends one user message with the failing output, wrapped as untrusted tool data
  (at most 6,000 characters), and continues the same loop. The repair uses the same workspace,
  route, pool and deadline, and the remaining step, tool, token and cost limits. A retried
  activity or record of that attempt returns the same repair.
- **After the repair.** The next final answer publishes with no repair offered. The tests run
  again (`repair: "after_repair"`), and the pull request is a draft or ready according to that
  result. The final evidence and `PR_OPENED` carry `testRepair`: the first report's revision,
  outcome, counts and log, and whether the repair changed the tree. Only the final report is
  evidence about the pull request.
- **When the repair runs out.**
  - Out of allowance (step, tool, token or cost limit, or an answer over the token limit): the
    workspace is published as it stands, with its own report, and the run ends
    `completed_unverified` saying so.
  - Out of time, cancelled, or a failed answer: the existing rules apply, and the effect fence
    refuses any further model call or publication.

  The repair can never loop.

- **Replay.** The new branch runs only when `ctx.testRepair` is true and the patch is active.
  Histories recorded before the change replay unchanged. The suite replays a hosted and a pool
  coding-run history recorded with the previous workflow code.

## Consequences

- Recovery is now safe after a lost acknowledgement on the branch or on the pull request. A
  mismatch is a visible conflict that the founder must inspect. It is never overwritten.
- One extra `POST git/trees` per publication. It creates no ref.
- A repaired run runs the tests twice and uses part of its own limits. The founder sees both
  reports in the run inspector.
- **Not done.**
  - Run intents and plan launches cannot ask for a repair.
  - An ADR-0097 incomplete or ADR-0113 filtered answer during the repair turn fails the run
    without publishing, as for any answer.
  - Older pool builds cannot verify what they recover. The evidence says so.
