# ADR-0174: Publish only if green through authorizations; expired authorizations in My Work

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api, contracts, database, web, worker
- **Amends:** ADR-0056 (run intents), ADR-0061 (clearance), ADR-0062 (plan launch),
  ADR-0051 (work queue), ADR-0169 (publish only if green), ADR-0170 (intent file source)
- **Requirements:** RUN-004, RUN-012, WORK-002, NFR-002 (tenant isolation)

## Context

ADR-0169 lets a person require passing final tests when starting a run from the task page. A
run that starts later, from a run intent (an advance authorization) or a plan launch, had no way
to carry that choice. It could still publish a failing draft.

The task page shows an active intent past its expiry as `expired`. The failed-handoff queue
item, however, waited for a stored failure, which is written only when the last blocker clears.
A founder therefore learned that an authorization had expired only after the upstream work
finished, when it was too late to renew it.

## Decision

### The publish gate is a term of the intent

- Migration 0157 adds `task_run_intents.publish_only_if_green`, which is false by default and
  false for every older intent. app_runtime holds no UPDATE grant on the column, and the intent
  guard lists it, with the 0153 pin columns, among the terms that never change.
- `RunIntentPut.publishOnlyIfGreen` and `PlanLaunchItem.publishOnlyIfGreen` record the choice.
  `RunIntent.publishOnlyIfGreen`, `PlanLaunchTask.launch.publishOnlyIfGreen` and
  `PlanLaunchOutcome.publishOnlyIfGreen` report it.
- At authorization, the run must be able to test and publish: the task needs a repository and
  the employee needs workspace tools. On a private pool, an online worker must also be a
  release with the `publish_only_if_green` feature (1.2.0). If any of these is missing, the
  request returns 409 `publish_gate_unavailable`.
- When the last blocker clears, `startAuthorizedWork` repeats the same check under the task
  lock, after the existing checks and before any savepoint, run or dispatch. If the check fails,
  the intent fails with a new failure code, `publish_gate_unavailable`. The clearance stays
  committed. If the check passes, `createRun` receives `publishOnlyIfGreen`, re-checks the
  repository and tools, and pins the choice on the run.
- Plan launch passes the choice to both of its branches: `createRun` for an immediate start and
  `putRunIntentTx` for a deferred one. Each row has its own savepoint, so an ineligible row is
  refused alone and the other rows still launch.

### Expired authorizations are derived and renewed exactly

- A new work-queue kind, `authorization_expired`, has its own slot and key prefix. An item exists
  when all of the following hold:
  - the intent is active;
  - it has no bound run (`run_id IS NULL`);
  - `expires_at <= now()`;
  - the task is neither accepted nor cancelled;
  - the task has at least one effective open dependency (`openDependencies`).
- The item is computed on every read, so reading the queue writes nothing. It carries
  `authorization` with the intent, the employee, the expiry, the author and the oldest open
  blocker (plus the number of open blockers). It links to the task's `handoff` section.
- The item follows the failed-handoff routing: it goes to the author while they hold
  `run.start`, and otherwise to anyone who holds `run.start`. Callers without `run.start` never
  see it. The item is not pushed.
- `RunIntentPut.replacesIntentId` names the pending intent that the form replaces (`null` means
  the person saw none). The API locks the task row and then the pending intent row. If the
  pending intent is a different one, is bound to a run, or has gone, the request returns 412
  `precondition_failed` and changes nothing. The replacement then cancels exactly that intent
  and audits `expired: true` when the intent had expired.
- A renewal runs the full authorization again: a new expiry within the allowed window, the
  employee's readiness, the caller's start authority, any pinned files and the publish gate.
  Clients that omit `replacesIntentId` keep the earlier behaviour.

### Private worker release

`PRIVATE_WORKER_VERSION` becomes `aicos-private-worker/1.3.0`. That is the release this round's
version-gated pool feature needs. This ADR adds no pool feature of its own.

## Consequences

- No path that starts a run on someone's earlier authority can drop the publish gate. If a
  private pool loses the feature while a task waits, the intent fails with a reason, and no
  dispatch or pool job is created.
- When tabs race, only one change wins. A renewal that races a replacement or a cancellation
  ends with at most one current authorization. A renewal that races the final clearance ends
  with exactly one outcome: either the renewed intent starts its one run, or the expired intent
  fails `expired` and the renewal is refused.
- Older intents and older clients behave as before.

## Verification

`tests/integration/intent-publish-gate.api.test.ts` covers:

- direct authorization with 403, 404, 400 and 412 responses and immutability;
- a legacy intent that has no gate;
- two clearances that race and start exactly one gated run;
- a pool that loses support, with zero runs, dispatches and pool jobs;
- a mixed plan with immediate and deferred rows;
- with Docker, a failing final report that writes no branch, commit or pull request;
- the expired item, its routing, a bound run, and races between renewal and replacement,
  cancellation and final clearance.
