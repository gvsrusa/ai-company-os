# ADR-0073: Acceptance receipts

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, database, contracts, web
- **Requirements:** WORK-002 (human acceptance), WORK-004 (requirement trace), KNW-005
  (accepted work becomes knowledge), NFR-002 (tenant isolation)
- **Amends:** ADR-0056 (review citations), ADR-0061 (review rule)

## Context

A reviewer could name a run and cite evidence when sending work back (ADR-0056), but the
acceptance transition refused both. The knowledge summary written on acceptance collected every
evidence record of the task independently, so it read as if all of it informed the decision.
Months later, nobody could tell which test, CI run or pull request head the founder looked at,
which version of the criteria they accepted, or on what basis they were allowed to accept.

## Decision

1. **An acceptance is a review decision like a rework.** `POST /v1/tasks/:id/transitions` with
   `to: accepted` (from `in_review`) accepts `reviewedRunId` and up to 20 `evidenceIds` under
   the same rule as a rework: the run must be a run of this task, the evidence must be recorded
   for this task, its runs or its pull requests. Anything else is 404 on its field, before
   anything is written. A new `noEvidenceCited: true` states explicitly that no evidence informed
   the decision; it is allowed only on acceptance and never together with citations (400).
   Migration 0064 widens `task_transitions_reviewed_run_review` to allow a reviewed run on
   `in_review → accepted`.
2. **The receipt is written in the transition's transaction.** `task_acceptance_receipts` (one
   row per acceptance, PK `(tenant_id, transition_id)`, composite FKs to the transition, the
   reviewed run and the pull request of the same task) freezes:
   - the task version the reviewer submitted with `If-Match`, its title and acceptance criteria;
   - the reviewer and their ADR-0061 review basis, and the reason;
   - `evidence_basis`: `cited` (the transition's citations), `none_cited` (explicit statement) or
     `not_stated` (an API client that said neither; the web form always says one or the other);
   - the pull request (the reviewed run's latest, otherwise the task's latest) with its head SHA,
     checks status and the commit those checks were read for.
     Citations (`task_transition_evidence`) now also copy the evidence record's `content_sha256`
     and `observed_at`. A later CI refresh moves the pull request's head and adds new evidence
     records; the receipt and its citations never change.
3. **Database guarantees.** ENABLE + FORCE RLS (tenant AND active member); insert only as the
   reviewer (`reviewer_id = auth.current_user_id()`); an insert trigger requires a matching
   `in_review → accepted` human transition by that reviewer, with the same reviewed run, created
   in the same transaction (`created_at = now()`), so a receipt cannot be back-filled onto an
   earlier acceptance. Rows are immutable (`immutable_row`), as are citations.
4. **Accurate labels.** `TaskDetail.acceptance` (`AcceptanceReceipt`) has a `kind`:
   - `recorded`: accepted through review with a receipt;
   - `workflow`: the capability-delivery workflow accepted the provider task (`source =
capability_delivery`; no review basis, run or evidence; `not_stated`). The workflow writes
     its receipt in `CapabilityService.setTask`;
   - `historical`: an acceptance with no receipt (before migration 0064). Only the transition is
     shown; nothing frozen is inferred.
     The requirement trace (`RequirementTrace.tasks[].acceptance`) carries a compact receipt (kind,
     who, version, evidence basis, cited ids, PR number and head).
5. **Knowledge summary.** `KnowledgeIngestService.taskAccepted` lists the cited evidence first,
   marked `[cited]`, and states how many records the reviewer cited (or that they cited none), so
   linked but uncited evidence is not presented as the basis of the decision.
6. **Stale submissions.** The version check (`If-Match`, 412) runs before any write, so a
   reviewer who decided on an older version gets no receipt and no transition; they re-open the
   task and decide on what is there now.

## Consequences

- The founder can answer "which test or PR informed this acceptance" from the task page and the
  requirement trace, at the exact head and digest seen at the time.
- Clients that accept without the new fields keep working; their receipts say `not_stated`.
- Acceptances before 0064 are labelled historical instead of being given an invented receipt.
