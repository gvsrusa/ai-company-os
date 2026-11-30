# ADR-0180: Change and Renew keep the authorized source; start terms beside a tested baseline

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** web (task page authorization form, project setup baseline panel)
- **Amends:** ADR-0170 (intent file source), ADR-0174 (renewal), ADR-0128 (tested baseline
  start), ADR-0122 (one repair), ADR-0169 (publish only if green)
- **Requirements:** RUN-004
- **Decision maker:** founder (pre-approved implementation, 2026-11-29)

## Context

1. **A renewal could drop the files it promised to keep.** The authorization form says that the
   expired terms are filled in. It restored the employee, the repair choice and the publish gate,
   but the file picker opened at "clean start". A founder who changed only the expiry replaced an
   authorization pinned to a recovered attempt (ADR-0170) with a clean start without noticing.
   **Change** had the same gap.
2. **The tested-baseline start had no terms.** "Start from this tested baseline" (ADR-0128) sent
   only the employee, repository and check id. The direct start already accepts the one-repair
   choice and the publish gate, but this route did not offer them.

## Decision

### 1. Change and Renew open with the stored source

- The form receives the pending intent's stored source (`RunIntent.startFrom`: run, terminal
  sequence, manifest digest and base commit). The picker opens in `checking` for that run, shows
  its run and base commit, and resolves it again from its records
  (`GET /v1/agent-runs/:runId/file-start`). The source is kept only when the answer is eligible
  and its terminal sequence, manifest digest and base commit equal the stored ones
  (`keptSource`). Any difference, or a failed check, is shown as a refusal that says the
  current authorization is unchanged. The form then offers only explicit replacements: "Choose an
  earlier attempt" or "Start clean instead".
- While the source is being checked or is refused, the form submits `startFromUnresolved` and the
  server action sends nothing (ADR-0170). A form opened with a stored source also submits
  `sourceKept`. The action refuses it unless the source is submitted (`startFromRunId`) or a
  clean start was chosen explicitly (`startClean`). A tampered or script-less form therefore
  cannot quietly turn a pinned authorization into a clean start.
- No API change. The API already resolves the pin at authorization (409
  `file_start_unavailable`, 412 when it is not the files shown) and again under the task lock
  when the last blocker clears. The task-version If-Match and `replacesIntentId` (412) checks
  still apply, so a stale form creates neither an intent nor a run.

### 2. Start terms beside the tested commit

- The tested-baseline confirmation shows the two direct-start choices as checkboxes: "Let the
  agent fix a failing final test once" and "Publish only if final tests pass"
  (`BASELINE_START_FIELDS`). They are submitted in the same idempotent `POST
  /v1/tasks/:taskId/runs` as `baselineCheckId` (`baselineStartBody`). A refused start keeps the
  ticked choices.
- Every existing check is unchanged and comes first: the provider head, repository, execution
  environment, profile and runner image (ADR-0128), and workspace tools (ADR-0122/0169). The
  private-pool feature gate that keeps a gated run away from a worker older than
  `aicos-private-worker/1.2.0` also still applies (ADR-0169).

The form logic is in `apps/web/src/app/run-terms.ts`, which has no runtime imports. The forms,
their server actions and the integration tests all call the same functions, so the tests send
exactly what the forms send.

## Consequences

- Renewing or changing an authorization pinned to an attempt keeps those exact files unless the
  person chooses otherwise. When the files can no longer be used, nothing changes until the
  person makes an explicit choice.
- A founder's first coding run can start from a tested commit and also be gated or allowed one
  repair, without going through the generic start dialog.

## Evidence

- `apps/web/src/app/run-terms.test.ts` (unit): keep or refuse the stored source, the inputs and
  body the picker produces, and an explicit clean start.
- `tests/integration/intent-keep-source.api.test.ts`: an expiry-only renewal that keeps an older
  attempt even though a newer one exists, with the final clearance inheriting the exact edit and
  deletion; a damaged artifact (nothing sent, old intent intact, explicit clean start works); a
  deliberate clean start; concurrent replacement and a changed task (412, no intent, no run);
  other tenant 404, auditor 403.
- `tests/integration/baseline-start-terms.api.test.ts` (Docker): a passing baseline followed by an
  edit that fails its final tests keeps the tested SHA, gets one repair and publishes nothing; a
  double submission is one run; a moved head and a changed profile start nothing; an older
  private worker never gets the gated work, while the repair-only start runs there.
