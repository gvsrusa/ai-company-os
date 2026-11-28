# ADR-0074: Repository test profiles, and rework that continues from the reviewed pull request

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** worker, api, database, web
- **Requirements:** LIF-003, WORK-002, RUN-012, SEC-004, NFR-003
- **Decision maker:** founder (pre-approved implementation, 2026-11-28)
- **Amends:** ADR-0046 (pool job contract), ADR-0056 (rework feedback)

## Context

1. Both worker paths verified a coding run with `node --test` before publishing. Exit zero
   counted as passing, so a repository whose suite never ran (no test files, another language,
   a missing package) produced a pull request reported as tested. Every handoff for such a
   repository carried a false signal.
2. Rework feedback reached the next run (ADR-0056), but its workspace started from the default
   branch. An agent asked to fix one failing case first had to rebuild the rejected
   implementation, often differently from what the reviewer had read.

## Decision

### Test profiles (migration 0060)

1. **A repository has one versioned test profile.** `repository_test_profiles` (PK
   `(tenant_id, repository_id)`, composite FK to `repositories`, ENABLE+FORCE RLS: members read,
   owners/admins write as themselves, `bump_version`). `GET|PUT /v1/repositories/:id/test-profile`
   with `If-Match` (`"0"` while none is stored; a concurrent first write is 412). No row is the
   platform default: `node_test`, version 0. Changes are audited
   (`repository.test_profile_updated`, outbox `RepositoryTestProfileUpdated`).
2. **A profile names a runner, never a command line.** The catalog
   (`packages/domain/src/test-runners.ts`) has two runners, each a fixed argv in an image pinned
   by digest, run in the existing hardened sandbox (no network, read-only root, non-root, limits):
   - `node_test`: `node --test --test-reporter=tap` in `node:22-trixie-slim@sha256:68c7…`;
   - `python_unittest`: `python -m unittest discover -v` in
     `python:3.13.17-slim-trixie@sha256:d98c…` (published 2026-10-21; the newest 3.13 build was
     four days old and was not used), with `PYTHONDONTWRITEBYTECODE=1`.
     Dependencies are what the image holds offline plus what the repository commits. The sandbox
     refuses any image that is not digest-pinned and any variable name outside `[A-Z][A-Z0-9_]*`.
     The timeout is 30–150 s: the `run_tests` tool runs inside a 3-minute activity (the database
     allows up to 600 s for a later, longer worker path).
3. **The run snapshots the profile in the database.** A `BEFORE INSERT` trigger on `agent_runs`
   sets `test_profile` from the task's repository (`{repositoryId, runner, version,
timeoutSeconds}`, default when none), whichever path creates the run (manual start, run intent,
   plan launch), replacing any value the inserting role supplied. Neither role has UPDATE on the
   column. A profile change reaches only runs created afterwards.
4. **The report is computed, not claimed.** `testOutcome` parses the runner's own summary (TAP
   `# tests`/`# fail`/`# cancelled`; unittest `Ran N tests`/`FAILED (…)`) into one of `passed`,
   `failed`, `no_tests`, `missing_dependencies` (Node `Cannot find package`, Python
   `ModuleNotFoundError`), `timed_out`, `unsupported_runner`. `passed` needs exit 0, at least one
   test and no failures; exit 0 with no count is `no_tests`. The report (runner, profile
   version, command, image, outcome, tests, failed, exit code, timeout, log digest) is recorded in
   `SANDBOX_EXECUTED.report`, the `provider_test` evidence summary (origin `sandbox:<command>`),
   `PR_OPENED.testOutcome` and the pull request text. A pool's result is re-parsed by the platform
   for the run's own snapshot; a pool that ran another runner is refused.
5. **Anything but `passed` stays a draft.** Both paths open the pull request with GitHub
   `draft: true` unless the report passed; the title names the outcome ("no tests ran",
   "dependencies missing from the sandbox image", "timed out", "tests failing"). Human review and
   merge approval gates are unchanged.
6. **Private pools offer runners explicitly.** `PRIVATE_POOL_TEST_RUNNERS` (default `node_test`)
   lists what a pool's Docker can run. The platform sends the run's snapshot (runner name,
   version, timeout) with `run_tests` and `publish` jobs; a pool that does not offer the runner
   runs nothing, returns `sandbox: null` (`unsupported` for the tool), and opens a draft. The
   `run_tests` tool then reports a TOOL_FAILED the model reads as data. Older pools reject the new
   fields as invalid input and the run fails visibly (no silent default).

### Continuing from the reviewed pull request (migration 0060)

1. **Pinned on "Send back".** `POST /v1/tasks/:taskId/transitions` (in_review → ready only)
   accepts `continueFrom: { pullRequestId, headSha }`. In the rework's transaction the API pins
   `rework_continuations` (PK `(tenant_id, transition_id)`, composite FKs to the transition and to
   a pull request of the SAME task, immutable, ENABLE+FORCE RLS): repository, number, head SHA,
   head/base branch and base commit as recorded. Refusals: another task's or tenant's pull
   request, or one no longer in the task's repository → 404 on `continueFrom.pullRequestId`;
   recorded state not open → 409; recorded head ≠ the head the reviewer saw → 409 (moved); on
   any other transition → 400. `pull_requests` gained `UNIQUE (tenant_id, company_id, task_id, id)`.
2. **The next run finds it through its feedback.** The run already snapshots the rework
   (`feedback_transition_id`); a new `aicos_worker` policy shows only that transition's
   continuation. At preparation the worker re-checks the provider with the run's credentials
   (hosted) or the pool's own token (pool): the pull request must be in the task's current
   repository, open, and still at the pinned head. Otherwise the run fails with
   `ContinuationRefused` before any workspace exists; it never falls back to the default branch.
3. **Crash recovery keeps the decision.** `WORKSPACE_PREPARED` records the start commit (the
   pinned head) and the continuation. A lost working copy is rebuilt from that commit plus the
   recorded writes on either path; later movement of the original pull request does not change
   where the run started or what it publishes.
4. **A linked replacement, both histories kept.** Publication commits on the run branch with the
   pinned head as parent (original changes plus the fix), opens a new pull request for the
   original base branch whose text says "Replaces #N … #N and its review stay as they are", and
   records `pull_requests.continues_pull_request_id` (same-task composite FK) and the original
   base commit as its `base_sha`. The original pull request is not closed, pushed to or edited.
   `GET /v1/agent-runs/:runId/continuation` returns the pin and the replacement; the task page
   labels the replacement and the run page says where the run started.

## Consequences

- A repository whose suite cannot run in the sandbox is visible as such on every pull request
  instead of passing silently; owners choose the runner once per repository.
- Two runners only. Adding one is a catalog entry with a pinned image and its own output parser;
  installing dependencies at run time stays out of scope (the sandbox has no network).
- The `RepositoryService.openPullRequest` input gained an optional `draft`.
- Tests: `tests/integration/test-profiles-continuation.api.test.ts` (real Docker sandbox, real git
  fixtures behind a GitHub stand-in, hosted worker and an in-process pool),
  `packages/domain/src/test-runners.test.ts`.
