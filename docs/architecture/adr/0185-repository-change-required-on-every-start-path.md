# ADR-0185: "Repository change required" on every start path

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** runtime (run intents, plan launch); web (task page authorization form, tested
  baseline panel, plan launch step)
- **Amends:** ADR-0179 (repository change required), ADR-0174 (renewal names the intent it
  replaces), ADR-0180 (Change and Renew keep the authorized terms; baseline start terms),
  ADR-0062/0133 (plan launch)
- **Requirements:** RUN-004
- **Decision maker:** founder (pre-approved implementation, 2026-11-29)

## Context

ADR-0179 pinned "Repository change required" on a direct start and on a run intent, but only the
direct start form offered it. The authorization form never sent it, so **Change** or **Renew** of
a required-change authorization silently produced one without the requirement. The tested
baseline start and plan launch (immediate and deferred rows) did not carry it at all.

An omitted boolean in `RunIntentPut` meant `false`, so a replacement could not tell "keep what
is stored" from "turn it off".

## Decision

1. **Server: omission is not removal on a replacement.** On `PUT /v1/tasks/:taskId/run-intent`
   that names the pending intent (`replacesIntentId` is a uuid, checked under the row lock as
   before), an omitted `repositoryChangeRequired` keeps the replaced intent's value. Only an
   explicit `false` turns it off. A new authorization (`replacesIntentId: null`, or an older
   client that omits `replacesIntentId`) defaults to `false`. The task-version (412) and
   replacement-intent (412) checks are unchanged. The intent stays immutable (migration 0162
   guard); a replacement is a new row. No migration.
2. **Authorization form.** The term fields come from one builder (`intentTermFields` in
   `apps/web/src/app/run-terms.ts`), shared with the integration tests. Change and Renew open with
   the stored repair, publish-gate and repository-change values ticked as stored. The help text
   gives the stored value and says what keeping or clearing the box does. A hidden
   `repositoryChangeOffered` marker turns an unticked box on a replacement into an explicit
   `false` (`runIntentRequest`). The confirmation and the pending authorization summary state the
   effective choice.
3. **Tested baseline.** `BASELINE_START_FIELDS` adds the box and `baselineStartBody` sends it in
   the same idempotent start. Every baseline check (head, profile, image, environment) is
   unchanged.
4. **Plan launch.** `PlanLaunchItem.repositoryChangeRequired` goes to `createRun` (immediate) or
   `putRunIntentTx` (deferred), under the item's savepoint. An ineligible row (no repository, or
   an employee without `workspace_write`) is refused alone (`repository_change_unavailable`) and
   leaves no run, intent or launch record. `PlanLaunchOutcome.repositoryChangeRequired` and
   `PlanLaunchTask.launch.repositoryChangeRequired` report what was recorded. The launch step
   shows it on each row, and the launch result names the rows that must change the repository.
5. **Re-checks at start.** These are the existing checks. When an intent is used, the run creator
   re-checks the repository and the write grant: a lost grant fails the intent before any run.
   The worker re-checks the private-pool capability (`require_change`, 1.4.0) when the run
   starts: an incompatible pool ends the run there with nothing dispatched.

## Consequences

- A required-change authorization survives an expiry-only renewal, and the run it starts still
  requires a change.
- Other boolean terms (`testRepair`, `publishOnlyIfGreen`) keep their ADR-0174 API meaning, where
  omitted means false. They are preserved because the form re-sends them as stored.
- Tests: `tests/integration/change-required-start-paths.api.test.ts`, and
  `apps/web/src/app/run-terms.test.ts`.
