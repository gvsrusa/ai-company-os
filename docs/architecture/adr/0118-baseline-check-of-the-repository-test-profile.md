# ADR-0118: Baseline check of the repository's test profile before the first coding run

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api, worker, database, web
- **Requirements:** RUN-013, LIF-003, RUN-012, SEC-004, NFR-003
- **Decision maker:** founder (pre-approved implementation, 2026-11-29)
- **Amends:** ADR-0074 (test profiles), ADR-0046 (pool jobs), ADR-0098 (first-run pair)

## Context

First-run setup (ADR-0098, ADR-0114) can show that a task and an AI employee can start, but the
founder first learns that the repository's suite cannot run in the sandbox (zero tests, a
package missing from the offline image, a failing or hanging suite, a runner the employee's
private pool does not offer) after the agent has spent model calls on the task: the
pre-publication report (ADR-0074) is the first time the profile ever runs.

## Decision

1. **An explicit, authorized check of the selected pair.** Beside the run-preview step, "Test
   this repository setup" sends `POST /v1/tasks/:taskId/baseline-checks { agentId }`
   (`run.start`: owners, admins, members) with `If-Match` = the test profile version the person
   saw (`"0"` for the platform default; a profile changed since is 412, none is 428). The task's
   repository must be a verified GitHub repository on an active connection, the employee of the
   task's company and not retired, its pool (if any) active and recently seen; otherwise 409
   `baseline_check_unavailable` (or 503 `pool_offline`). One open check per repository and
   execution environment (409 `baseline_check_in_progress`, partial unique index). Audited as
   `repository.baseline_check_requested` (outbox `RepositoryBaselineCheckRequested`).
2. **Every input is bound at the request (migration 0105, `repository_baseline_checks`).** The API
   reads the default branch head through the repository's connection and records it; the
   database snapshots the test profile from `repository_test_profiles` (as for runs, replacing
   any supplied value) and sets the deadline (timeout + 10 minutes); the API records the runner
   image of the profile's runner, the repository's owner/name, the connection and the platform
   or pool of the selected employee. A guard trigger keeps these inputs immutable, allows only
   queued → running → completed|failed and queued → failed, and lets the API (app_runtime) only
   fail a check that is queued or past its deadline. ENABLE+FORCE RLS: members read; requests are
   inserted as the requesting member; composite `(tenant_id, company_id, …)` FKs to project,
   task, agent, repository, connection and pool; no deletes.
3. **The worker runs exactly that, with the existing sandbox and parser.** The API signs a work
   envelope whose run id is the check id and starts workflow `baselineCheck` on the spend-ledger
   queue (one activity attempt, then the check ends completed or failed, never silent). Bound by
   `app.run_id`, the worker's RLS shows that check only, its connection and its company's
   secrets while it is open, and its pool. The worker refuses a check whose pinned image is not
   the one its catalog runs, downloads the pinned commit (never the moving branch), runs
   `runTestRunner` in the hardened sandbox and stores `testReport` (the same outcomes as
   pre-publication: `passed`, `failed`, `no_tests`, `all_skipped`, `unreadable_report`,
   `missing_dependencies`, `timed_out`, `unsupported_runner`) and the full log with its digest.
   A branch push or profile change while it runs does not change what it ran or reports.
4. **On the employee's private pool, the pool runs it.** A pool job may now belong to a check
   instead of a run (`pool_jobs.baseline_check_id`, kind `baseline_tests`, exactly one owner;
   `run_id` became nullable). The fence trigger gives a check's job the check's deadline and
   refuses it unless the check is running. The pool resolves its own repository token, does not
   download anything for a runner it does not offer (`unsupported` → `unsupported_runner`, a log
   saying nothing ran), and returns the raw sandbox output, which the platform re-parses; an
   answer for another runner is refused. Older pools reject the unknown kind and the check fails
   visibly after the lease attempts.
5. **A check is not a run.** It creates no agent run, model reservation, pull request, task
   transition or evidence record, and nothing gates on it: a failing baseline is information,
   and a task meant to fix it still starts.
6. **Staleness is per selection.** `GET /v1/tasks/:taskId/baseline-check?agentId=` (`run.read`)
   returns the profile a check would run, the provider's current head (null when unreadable),
   and the latest check of the same repository on the same execution environment (platform, or
   that pool). A check of another repository or environment is never shown for this selection.
   It is `current` only when completed and the profile version, runner image and head still
   match; otherwise `stale` lists `profile_changed`, `runner_image_changed`, `head_moved`.
   `GET /v1/baseline-checks/:checkId` returns one check with its full log.
7. **Web.** The setup checklist shows the check under the steps while no coding run has started:
   command and profile version, repository, platform or pool, the outcome as a status badge, the
   test count, the commit, an "Out of date" line, the log (plain text, never HTML) and "Test this
   repository setup" / "Test again"; people who cannot start runs see who can. The page refreshes
   while a check is open.

## Consequences

- The founder sees the suite's result on the code as it is, on the environment the employee
  will use, before any model call; a check costs sandbox time only.
- Recovery: a check left open past its deadline (worker lost) is failed by the next request for
  the same repository, so it never blocks a new check.
- Proof: `tests/integration/baseline-checks.api.test.ts` (real Docker sandbox, GitHub stand-in
  over real git fixtures, platform worker and an in-process pool): passing, zero tests with exit
  zero, missing dependency, timeout, unsupported pool runner, a branch push and profile change
  while running, two repositories and two environments that do not satisfy each other, zero
  model calls and zero publication attempts, auditor 403, other tenant 404, stale profile 412.
