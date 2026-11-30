# ADR-0179: Repository change required: catch an empty coding deliverable before review

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** database, worker (platform and private pool), api, contracts, web
- **Amends:** ADR-0092 (deadline and effect fence), ADR-0122 (verified publication and one
  repair), ADR-0127 (recorded writes are the publication), ADR-0164 (deletions), ADR-0169
  (publish only if green), ADR-0174 (run intent terms)
- **Requirements:** RUN-005, RUN-012, LIF-003, NFR-002

## Context

A coding agent can give a final answer, leave no files and no pull request, and still move the
task to `in_review` ("No files were changed, so no pull request was opened."). For a text-only
investigation that is the right result. For an implementation task it is a failed deliverable
that a person only finds when they open the review. Counting writes does not settle it: an agent
can write a file and then write the original back, or create a scratch file and delete it.

## Decision

### The choice, pinned at start

- `RunStart.repositoryChangeRequired` (default false) is pinned on the run:
  `agent_runs.repository_change_required` (migration 0162, insert only, no UPDATE grant for either
  role), `RUN_QUEUED.repositoryChangeRequired`, the `agent_run.queued` audit and
  `AgentRun.repositoryChangeRequired`. It needs a task with a repository and an employee with the
  `workspace_write` grant, else `409 repository_change_unavailable`.
- Deferred starts: `RunIntentPut.repositoryChangeRequired` is an immutable term of the intent
  (`task_run_intents.repository_change_required`, listed in `task_run_intent_guard`), checked at
  authorization, and passed to the run creator when the last blocker clears (which checks it again;
  a failure there fails the intent `not_ready`). Plan launches do not set it.
- The web start form offers "Repository change required" beside the publication options; the run
  page shows the choice and the new event.

### What counts as a change

The judgement uses the recorded tree that the publication would be made from (ADR-0127): the base
commit plus the final content of every recorded path. It does not use the working copy, and it
does not use the fact that something was written. In the clean verification copy, a written path
whose final bytes equal the base bytes is reverted, not changed (`cleanCopy().unchanged`). A
deletion of a path the base lacks was already left out of the tree changes (ADR-0164). The run
holds a net change only when some written path differs from the base or a deletion removes a base
path (`holdsNetChange`). A deletion-only change counts. No recorded operation at all is no change,
and no copy or pool job is needed to decide that.

### Decision point and records

- At the publication of a final answer, before any test or provider write: the existing pull
  request check comes first, so a verified PR found on recovery stays valid evidence. A retried
  attempt then returns its recorded withholding, repair or decision. Only after that is the tree
  judged.
- An empty tree records one `REPOSITORY_CHANGE_MISSING` at the publication's sequence + 1, with
  `{ revision, baseSha, operations, paths, correction: 'offered' | 'none', afterCorrection? }`. A
  retried activity returns the recorded decision. Nothing is tested and nothing is written: no
  branch, no commit, no pull request.
- **One correction.** The workflow asks for it (`correct`) only while a model step and a tool call
  remain (the same test as the ADR-0122 repair). The activity offers it only if none was offered
  earlier in the run. The correction message goes back as a kept user turn in the same loop, with
  the same workspace, route, pool, deadline and remaining budgets. Nothing is extended.
- **Empty again, or no allowance left:** the run ends `failed` with reason `repository_change_missing:
  …` and output = the agent's final answer + "No repository change was made, so nothing was
  published and the task did not go to review." The task goes to `failed`, not `in_review`.
- A budget, the deadline or a cancellation reached during the correction ends the run through
  those existing paths. Cancellation still wins at the finish (ADR-0092). An exhausted repair that
  publishes "as it stands" (ADR-0122) also fails with this reason when its tree is empty.
- Ambiguous publications are unchanged. The judgement happens before any provider call and is a
  pure function of the recorded tree, so a retry after a lost acknowledgement reaches the same
  decision. A publication that did reach the provider keeps its ADR-0122 verified reconciliation
  path.

### Private pools (aicos-private-worker/1.4.0)

- The platform has no base archive for a private run, so the pool judges in its clean copy. A
  publish job of such a run carries `requireChange: true`. A tree with no net change returns
  `{ status: 'unchanged', revision }` before tests and before any provider write (the tarball read
  is the only provider call). The platform accepts it only if it asked, and only for exactly the
  recorded revision of the files it sent. Otherwise the run fails (`PoolResultInvalid`).
- The feature `require_change` (generated `needs`, `auth.worker_pool_lease` v_all; a worker version
  the platform cannot judge lacks it, like the publish gate) gates the job to 1.4.0. A run whose
  pool has no online worker with the feature fails at start (`repository_change_unavailable`)
  before any model call or job. A run with no recorded operation never needs a publish job.

### Replay

Workflow marker `required-repository-change-v1`, evaluated once right after the start, only for
runs pinned with the choice. Histories recorded before it, and every run without the choice, take
no new branch. The new `unchanged` result only comes from activities of runs that have the pinned
column.

## Consequences

- An implementation task can no longer reach review empty-handed. An investigation leaves the
  option off and behaves as before.
- The correction costs at most one more model turn, inside the run's own limits.
- Plan launches and the task page's deferred-authorization form do not offer the option yet. The
  API supports it on intents.
