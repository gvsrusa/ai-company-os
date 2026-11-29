# ADR-0161: Start a fresh coding run from an unpublished attempt

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api, worker, contracts, web, database
- **Amends:** ADR-0074 (continuation), ADR-0127 (working copy from records), ADR-0128 (pinned
  start commit), ADR-0133 (failed-run recovery), ADR-0152 (Files written)
- **Requirements:** RUN-004 (durable runs), RUN-005 (execution trace), NFR-002 (tenant isolation)

## Context

A run can exhaust its budget or fail after several useful edits. The founder can inspect and
compare those edits (ADR-0152, ADR-0157), but the only ways forward were a clean run from the
default-branch head (the failed-run checklist returns the task to Ready, ADR-0133) or a rework
continuation, which needs a reviewed pull request head (ADR-0074). An attempt that never opened a
pull request had no way to hand its files to the next run.

## Decision

1. **Eligible attempt.** A run of the same task that has a terminal event (`RUN_FAILED`,
   `BUDGET_EXHAUSTED`, `RUN_CANCELLED`, `RUN_COMPLETED`) and a terminal state, and:
   - no pull request (row or `PR_OPENED`): continue from a pull request with Request rework;
   - no `publication` effect authorization: a publication that started but recorded no pull
     request may have pushed a branch or opened one the platform does not know, so it is
     unresolved and excluded;
   - a `WORKSPACE_PREPARED` with a recorded base commit that is not a continuation (its base
     would be a reviewed head, ADR-0074);
   - at least one final file, each final version stored as a `file_content` artifact **of that
     run** whose stored digest and recomputed SHA-256 equal the recorded digest (the ownership
     and digest rule of ADR-0152);
   - at most 200 files and 4 MB;
   - the task's repository is still the one the attempt worked on (`agent_runs.test_profile`).
     The final files fold the attempt's own inherited files (a chain of such starts) and then its
     successful `workspace_write`/`workspace_edit` events up to the terminal event; the last
     write of a path wins and first-write order is kept.
2. **`GET /v1/agent-runs/:runId/file-start`** (`run.read`) returns `source` (eligible, refusal
   code and text, terminal event, base commit, repository, final files with digest, size and
   write count, total bytes, manifest digest, last test result) and, for a run that was started
   this way, `startedFrom` (source, terminal sequence, base, manifest digest, each inherited file
   and how many of the run's own writes changed it afterwards). A run of another tenant is 404.
3. **Start.** `POST /v1/tasks/:taskId/runs` accepts `startFrom: { runId, terminalSeq,
manifestDigest }`. Under the task lock, after the normal start checks (authorization, task
   state and version via the task lock, current policy and limits, readiness), the API
   re-resolves the source from its records:
   - another task's or tenant's run: 404;
   - not eligible, combined with a tested baseline, a task whose latest rework pins a pull
     request, a run without a repository or `workspace_write`, or files that would not fit one
     private worker job (1 MB less 64 KB, measured as `{path, content}` JSON) for a pool
     employee: 409 `file_start_unavailable`;
   - terminal sequence or manifest digest other than the one shown: 412.
     The manifest digest is SHA-256 over the source run, terminal sequence, base commit and each
     `path\0digest` in order. Nothing is inserted or dispatched on any refusal. Two concurrent
     starts are ordered by the task lock and the one-live-run-per-task index: one run.
4. **Pinned records (migration 0144).** `run_file_starts` (one per run; composite FKs to the run
   and source run of the same task and to the repository; base, terminal event, manifest digest,
   counts) and `run_file_start_files` (ordinal, path, digest, size, source write sequence, source
   artifact, and the new run's own copy of the artifact). Both immutable, ENABLE+FORCE RLS
   (`auth.current_tenant_id()` and `auth.is_active_member()` for `app_runtime`; the worker reads
   only its own run's rows). An insert trigger checks that the copy is the new run's
   `file_content` artifact and the source artifact the source run's, both holding the pinned
   digest. `RUN_QUEUED` and the `agent_run.queued` audit record `startsFrom`.
5. **Worker.** The run's start commit is the attempt's base (the ADR-0128 pin seam:
   `runBaselinePin` returns it; `WORKSPACE_PREPARED` records `startsFrom`; a commit that cannot
   be downloaded stops the run before its first model call). The reconstruction inputs of
   ADR-0127 (`recordedWrites`, `recordedWriteDigests`) list the inherited files first, in pinned
   order, verified like recorded writes, so the committed state, every rebuild, the clean
   verification copy, pool recovery and the publication include them. A private pool's first
   preparation carries them with the base. The model is told, as untrusted data, that the
   working copy holds the attempt's files and which paths.
6. **Own evidence.** The new run has its own identity, events, test reports, costs and pull
   request. Files written labels tested and published versions with revisions that include the
   inherited files. The run inspector shows **Started from another attempt** (inherited files,
   as inherited or changed after) beside Files written (the run's own writes).
7. **UI.** On the task page, when the task is Ready with no live run and the latest attempt is
   eligible, the decide panel says so and offers **Start from these files** next to Start a run.
   The dialog shows the attempt, its base commit, its final changed paths and its last test
   result, then the normal run preview (with `fromRunId`, which adds a blocking
   `file_start_refused` reason when the start would be refused).

## Consequences

- A budget-exhausted or failed attempt's useful edits carry forward without a pull request,
  pinned to exactly what the person saw, and never fall back to the moved branch head.
- Inherited bytes are copied once per start (bounded at 4 MB) so each run owns its evidence.
- Not done: starting from an older attempt than the latest from the task page (the API accepts
  any eligible attempt of the task); run intents and plan launches cannot pin a source.
- Tests: `tests/integration/file-start.api.test.ts` (hosted and private pool, real Docker
  sandbox, git fixtures behind a GitHub stand-in).
