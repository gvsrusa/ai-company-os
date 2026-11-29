# ADR-0099: Reviewer-cited requirement coverage; quality credit for the reviewed run

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, contracts, web
- **Amends:** ADR-0030 (requirement traceability), ADR-0073 (acceptance receipts), ADR-0034
  amendment (review outcomes steer `observed` routing)
- **Requirements:** WORK-004, RUN-009, WORK-002
- **Decision maker:** founder (pre-approved implementation, 2026-11-28)

## Context

1. **Coverage vs. what the reviewer cited.** A requirement is `verified` (ADR-0030) when a linked
   task is accepted and any evidence exists on the task or one of its runs. A failed or abandoned
   attempt's evidence satisfies that rule even when the reviewer who accepted the task explicitly
   cited nothing. Acceptance receipts (ADR-0073) already record what the reviewer cited, but the
   project's requirement list showed only the coverage status.
2. **Quality credit to the wrong run.** Acceptance and rework can name the reviewed run
   (ADR-0056/0073), but `recordReviewOutcome` picked the task's latest succeeded run. A verdict on
   an older attempt could change the score of a different model route.

## Decision

1. **Coverage stays.** `RequirementList.items[].trace` and `RequirementTrace.status` keep the
   ADR-0030 rule unchanged for consumers that rely on it.
2. **A separate, named measure.** `acceptanceCitations` (`AcceptanceCitationSummary`) on every
   requirement in the project list and on the trace counts the linked tasks that are accepted, by
   what their latest acceptance recorded (`AcceptanceCitation`):
   - `cited` (`acceptedWithCitedEvidence`): a review receipt with `evidence_basis = cited` and at
     least one immutable citation (`task_transition_evidence`) on that acceptance;
   - `none_cited`: the reviewer stated no evidence informed the decision;
   - `not_stated`: a review receipt that said neither;
   - `workflow`: the capability-delivery workflow accepted it (no reviewer cited anything);
   - `historical`: accepted without a receipt.
     Evidence that merely exists on the task, its runs or its pull requests never counts as cited.
3. **One derivation.** `linkedAcceptanceCitations` in `requirements.service.ts` (one SQL query,
   latest acceptance by `created_at DESC, id DESC`, the receipt order) feeds the list counts, the
   trace counts and each trace task's `acceptance.citation`.
4. **Link to the receipt and its observations.** Each trace task's acceptance carries its
   `transitionId` and `citedEvidence`: the cited records' type, origin, digest and observation
   time as frozen with the acceptance. A later CI refresh or new evidence changes neither. The
   web trace links each acceptance to the task's receipt (`#receipt-h`) and lists the cited
   observations; the project list shows "Reviewer cited n of m accepted".
5. **Wording.** A receipt shows what the reviewer consulted, not that every acceptance criterion
   passed; the UI says so next to the measure.
6. **Quality credit follows the validated review attribution.** In the review transaction,
   `recordReviewOutcome` takes the reviewed run when the decision names one (already validated as
   a run of this task, 404 otherwise) and counts it only when that run succeeded. Without a named
   run it counts only when the task has exactly one succeeded run; with several it records
   nothing rather than guess. The route is the one in that run's final `MODEL_COMPLETED` event,
   so a fallback gets the credit; a run without a completed model step records nothing. The
   first verdict on a run still wins (`UNIQUE (tenant_id, company_id, run_id)`), and a refused,
   stale or foreign review writes nothing because nothing commits. The sample written (or
   `null`) is in the transition's audit metadata as `qualitySample`.
7. **No migration, no rewrite of history.** Existing `model_quality_stats` rows stay as recorded:
   the original attribution of an unnamed past review cannot be re-established.

## Consequences

- The founder can tell, per requirement, how many accepted tasks a reviewer accepted on cited
  evidence, and open the receipt to see exactly which observation they consulted.
- Observed routing may see slightly fewer samples (ambiguous unnamed reviews are skipped); the
  web review form names the run, so those cases come from API clients.

## Tests

- `tests/integration/requirement-cited-evidence.api.test.ts`
- `tests/integration/review-quality-attribution.api.test.ts`
- Existing: `routing.api.test.ts` (review outcomes), `acceptance-receipts.api.test.ts`,
  `capability-delivery-receipts.api.test.ts`
