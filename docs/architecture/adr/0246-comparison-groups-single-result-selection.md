# ADR-0246: Comparison groups and single-result selection

- **Status:** Accepted (18: two isolated attempts against one pinned brief, side-by-side
  comparison, one immutable selection and a publication fence; the 1,000-run comparison
  reservation and stop drills remain outstanding release evidence)
- **Date:** 2026-12-08
- **Owner:** database (0241), api (`comparison_groups/`), contracts (`comparison-groups.ts`),
  web (task › Compare attempts)
- **Builds on:** ADR-0161 (start from an attempt's files, manifest digest), ADR-0079/0207
  (`run_effect_fence()`), ADR-0221 (admission and spend envelopes), ADR-0230 addendum 17c (seat
  generation fence, integrated before this one)
- **Source:** docs/design/cowork/BATCH6.md §18, DECISIONS.md Batch 6 reservations (0241 / 0246)

## Context

A person sometimes wants two independent attempts at one brief — two employees, or the same one
twice — and to choose the better result. The ordinary path keeps one active run per task, which
must stay true. Two attempts must not see or write each other's bytes, each must spend only its
own reservation, the loser's spend and evidence must remain inspectable, exactly one result may
ever be selected, and only the selected result's exact bytes may enter the normal publication
path. A stop must end every further effect of the group.

## Decision

1. **Each attempt is an isolated comparison child task with one run.** Creating a group copies
   the parent task's brief (title, description, criteria, repository) into two child tasks
   (`source = 'comparison'`, `source_ref = comparison-group:<id>`) and starts one run on each
   through the ordinary start path (policy, employee, company pause and readiness rechecked).
   A child task takes no further implementing run (trigger), so the one-active-run guard is
   untouched and the attempts never share a workspace, file history or artifact set. Each
   attempt records its staging namespace `comparison/<group>/<ordinal>`.
2. **The brief and inputs are pinned.** The group binds the parent task's `version` (brief
   revision) and a digest of its brief; create is refused with 412 when either changed since the
   preview. Both attempts carry the same common input digest (checked by trigger).
3. **Both bounds are reserved atomically before dispatch.** Under the company spend lock (the
   lock admission takes), the joint headroom — the project's monthly remainder and the company's
   rolling remainder, each less every other running group's outstanding attempt reservations —
   must cover the sum of both caps, or nothing is created (`comparison_headroom_insufficient`).
   Each run's cost ceiling is its attempt's cap; the group cap equals the sum of the two
   reservations (deferred constraint). Both runs are committed in one transaction and only then
   handed to dispatch, which admits each as usual.
4. **One immutable selection.** `comparison_selections` is insert-only with `UNIQUE (group)`.
   A selection binds the group revision (If-Match), the attempt and run, the run's terminal event
   and the exact output digest (the ADR-0161 file manifest digest recomputed at selection). Only
   an owner, an admin or the parent task's reviewer selects, and only after opening that attempt's
   evidence at that digest (the first open per person is recorded). Concurrent opposite
   selections: one commits, the other receives 409 or 412. A still-running unselected attempt is
   cancelled.
5. **Selection and publication are separate.** Publishing the selected result is the normal
   path: a run of the parent task started from the selected attempt's files (`startFrom`), with
   its normal destination, authority and confirmation. `run_file_starts` may now name a source
   run of another task only when it is the selected attempt of a group of this task, at the
   selected terminal event and digest, in a group that was not stopped; the same-task foreign key
   is replaced by a company-scoped run key plus that trigger. A publication receipt is written
   for each such run.
6. **Fences on every effect path.** Attempt runs never publish themselves:
   `comparison_publication_fence()` refuses their publication authorizations (worker publication)
   and publication-evidence attachments. `comparison_fence()` runs inside `run_effect_fence()`
   after the 17c seat fence: a stopped group refuses every further effect of its attempts and of
   runs publishing its result; a selection refuses the unselected attempt's. Dispatch recovery
   reaches the same fence. Cross-attempt file starts (a sibling's files on an attempt's task) are
   refused.
7. **Spend settles once.** Nothing releases a reservation early. Every model call of either
   attempt, the loser's included, settles once through the ordinary spend ledger; held and
   ambiguous charges stay held for reconciliation and are shown per attempt.

## Consequences

- An attempt's worker publication step is refused by design, so an attempt that reaches
  publication ends with that refusal recorded; its files remain a valid source (ADR-0161).
- Comparison needs a task with a repository and employees with workspace tools for the
  publication step; tasks without a repository are refused at preview.
- Comparison child tasks appear in the project's task records with their origin, so their runs,
  evidence and spend remain inspectable after selection or stop.
- Outstanding: three 1,000-run comparison bursts and the 10/100/1,000 group stop drill
  (BATCH6.md, Batch 5 follow-ups) are release evidence not produced by this change.
