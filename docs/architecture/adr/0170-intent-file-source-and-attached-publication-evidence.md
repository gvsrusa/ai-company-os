# ADR-0170: Pin recovered files on a run authorized in advance, and attach a recovered pull request to its task as dated evidence

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** database, api, contracts, web
- **Amends:** ADR-0056 / ADR-0061 (run intents), ADR-0161 / ADR-0166 (start from an attempt's
  files), ADR-0167 (publication check)
- **Requirements:** RUN-004, RUN-005, WORK-004, NFR-002 (tenant isolation)

## Context

1. A founder can start a run now from an earlier attempt's files (ADR-0161, ADR-0166). When the
   task must first wait for a dependency, the run intent forwards the one-repair choice but had
   no file source, so the authorized run always started clean (ADR-0166 "Not done").
2. ADR-0167 can prove that GitHub holds the run's exact publication after the worker lost the
   answer, but the verified pull request was only a link: it could not be cited in the task's
   evidence workflow (ADR-0167 Consequences).

## Decision

### 1. Start from these files when unblocked

- `RunIntentPut.startFrom` (the direct start's `RunStartFromFiles`: run, terminal sequence,
  manifest digest). `putRunIntentTx` resolves it under the task lock with the direct start's
  `fileStartFor` (same task, repository, artifact digests and ADR-0164 deletions, not coding,
  rework continuation, private-worker job size) and `assertPinned` (412 when not the files
  shown). Refusals: 404 another task or tenant, 409 `file_start_unavailable`, 412.
- Migration 0153 adds `task_run_intents.start_from_run_id`, `start_from_terminal_seq`,
  `start_from_manifest_digest`, `start_from_base_sha`: all four or none (check); a composite FK
  `(tenant_id, company_id, task_id, start_from_run_id)` holds the source to the intent's own task;
  no UPDATE grant, so the pin is a term of the authorization. `RunIntent.startFrom` shows it.
- When the last blocker clears, `startAuthorizedWork` (task locked, intent locked) keeps its
  order: expiry, task version, the author's current right to start runs, task state; then the
  pinned source is re-resolved with the same checks plus the recorded base commit, before
  readiness. An unusable or changed source fails the intent with the new failure code
  `source_unavailable` and its reason, in the clearing transaction, before any run or dispatch.
  The run creator re-checks the pin once more (`createRun(..., { startFrom })`); a refusal there
  also fails the intent as `source_unavailable`. Nothing ever falls back to a clean start or to
  the latest attempt. Intents without a pin (all earlier ones) start clean as before.
- Web: the authorization form reuses the attempt picker (heading **Start from these files when
  unblocked**); only a resolved choice is submitted, and a pending or refused choice refuses the
  authorization instead of submitting a clean one. The pending authorization names the source
  run and base commit.

### 2. Attach verified PR to task

- `POST /v1/agent-runs/:runId/publication-checks/:checkId/task-evidence` (`task.write`), body
  `PublicationEvidenceAttach { pullRequestNumber, headSha }`: the pull request and head shown on
  the selected check (412 when the check is not that). The check must be `verified` and of the
  run's current target: the latest publication attempt, branch, base, target branch and
  repository it compared; refusals are 409 `publication_evidence_unavailable`.
- GitHub is compared again outside any transaction (`inspectPublication`, reads only). Only a
  verified answer with the same pull request number, URL, head, target, expected base and tree
  continues; a moved head, another target, a closed pull request, an incomplete tree listing or a
  provider refusal (lost access) records nothing.
- Then, under the task row lock, the local target is re-checked (no pull request recorded, same
  attempt, repository and connection) and one transaction inserts: the fresh observation
  (`run_publication_checks`, verified), one `evidence_records` row (subject the task, new type
  `publication_observation`, origin `github`, `observed_at` = the observation's time, summary
  with repository, pull request, head, base, tree, run, attempt and both check ids) and the link
  `task_publication_evidence` (migration 0153). A repeated or concurrent attachment of the same
  run, attempt, pull request and head returns the one record (unique key; 200 instead of 201).
- The link's insert trigger re-checks every relation (both checks verified, same run, attempt,
  repository, branch, pull request, head, base and tree; the fresh one by the attaching person
  within ten minutes; the evidence of the task, by that person) and refuses while the run has a
  recorded pull request or `PR_OPENED`. A per-run advisory lock is taken by that trigger and by a
  new insert trigger on `pull_requests`, so an attachment racing the ordinary record either
  commits first or sees it. The attachment is never a publication: it writes no pull request,
  event, run state, test result, acceptance or merge decision.
- ENABLE + FORCE RLS: tenant + active membership; inserts by owners, admins and members in their
  own name; append-only. Audited as `task.publication_evidence.attached`.
- Web: the run inspector's verified check offers **Attach verified PR to task** and lists the
  attachments (repository and number, observed head, observation time, who attached it). The
  evidence appears in the task's evidence and is citable in review like any task evidence.

## Consequences

- A run authorized to wait for its dependencies starts from exactly the attempt the person chose,
  or not at all, with the reason on the task.
- A recovered pull request can be cited in review as what GitHub held at a time; the run's
  outcome stays as it ended.
- Not done: plan launches still cannot pin a source; an attached observation is not imported into
  merge gates or releases.

## Verification

- `tests/integration/intent-file-source.api.test.ts`: an older attempt with an edit and a
  deletion, two dependencies cancelled at once, one run from that manifest; stale pin 412,
  another tenant 404, auditor 403, ineligible latest attempt 409; expired, changed task, revoked
  starter, damaged artifact and an employee moved to a private pool too small for the files each
  fail the intent with no run or dispatch; another task's source (404, and the composite FK), a
  partial pin, the runtime role cannot change a pin; an intent without a pin starts clean.
- `tests/integration/publication-evidence.api.test.ts` (ADR-0167's GitHub stand-in over a real
  git repository): attach, repeat and concurrent repeat yield one record with provenance, zero
  provider writes, cited by a review question; moved head, retargeted, closed, truncated tree,
  401 from GitHub, a failed connection, an auditor, a demoted member, another tenant: zero new
  evidence; a pull request record in flight makes the attachment wait and refuse; attached first,
  then recorded: still one pull request.
