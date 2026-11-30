# ADR-0190: An omitted knowledge review acknowledges no correction, and Renew changes only the expiry

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api (runtime transition, run intents), contracts, web (task page)
- **Amends:** ADR-0186 (reviewed knowledge at acceptance), ADR-0174 (renewing an authorization),
  ADR-0180 (Change and Renew keep the source), ADR-0185 (omission semantics of a replacement)
- **Requirements:** KNW-003 / KNW-009 (provenance and freshness), WORK-005 (task lifecycle),
  ORG-003 (dependencies), NFR-002 (tenant isolation)
- **Decision maker:** founder (pre-approved implementation, 2026-11-29)

## Context

ADR-0186 rechecks the corrected knowledge a reviewer saw, but only when the acceptance names it
(`reviewedKnowledge`). An older client that names a reviewed run without the field was accepted
without any comparison. Because such a correction predates the acceptance, the retrospective
queue (ADR-0173, ADR-0181) does not list it either, so the decision escaped both checks.

Renewing a run authorization (ADR-0174) went through the replacement PUT. That PUT reads an
omitted `publishOnlyIfGreen` or `testRepair` as false and takes the source from the body. The web
form rebuilt the stored terms, but any other client that only wanted "another day" had to rebuild
the whole authorization, and a mistake silently changed its terms.

## Decision

### 1. An acceptance that names a run but omits `reviewedKnowledge`

- It is treated as having acknowledged **no** correction. Under the ADR-0186 `FOR SHARE`
  lineage locks, before anything is written, the reviewed run's visible correction set is
  computed. Empty (a clean run, or corrections only behind a restricted successor the reader
  cannot see): the acceptance proceeds as before. Otherwise it is 409
  `review_knowledge_changed` (`errors[].path = reviewedKnowledge`). The web form's existing
  refresh path handles it. No receipt, transition, summary, event or dependent start is written.
- An acceptance that names no run, and every non-acceptance, are unchanged. The `no_run` and
  `run` forms keep their ADR-0186 rules.
- Commit order works as in ADR-0186. A correction that commits first is seen and refuses. One
  that waits for the acceptance's lock takes its time afterwards, so the retrospective queue
  lists it.

### 2. `POST /v1/tasks/{taskId}/run-intent/renew`

- Body `RunIntentRenew { intentId, expiresAt }` (strict). If-Match is the task version. The
  `run.start` permission is required, as for PUT.
- The task is locked, then the pending row, in the same order as a change. A different pending
  row, or one already used or cancelled, is 412 and nothing changes. A stale task version is 412.
- The employee, the exact source (run, terminal event, manifest digest and base commit) and
  every execution term (`testRepair`, `publishOnlyIfGreen`, `repositoryChangeRequired`) are
  copied from the stored row. `putRunIntentTx` then records the immutable successor, which
  rechecks eligibility, the publish gate and the source, and now also requires the stored base
  commit. The audit event carries `replacesIntentId` and `renewal: true`.
- A term, employee or source that no longer holds is refused with its own code and reason. The
  detail adds that renewing keeps every term and that **Change** chooses new ones, and
  `errors[].path` names the kept term. Task-level refusals (closed, waits for nothing, an
  invalid expiry) pass through unchanged.
- The replacement PUT and its omission semantics (ADR-0185) are unchanged.

### 3. Task page

- A pending (active or expired) authorization offers **Renew**: the expiry only, with the
  kept terms listed in plain words. It is the primary action once the authorization has expired.
  **Change** opens the full form as before.

## Consequences

- An older client can no longer accept past a visible correction. It now gets the same 409 as a
  stale form, and only where the missing field changes the decision.
- Renewing cannot silently drop a term or move the source. When something no longer holds,
  the person is told which term it is and makes a deliberate change.
- Races of a renewal against cancellation, replacement and consumption are serialized by the
  task and pending-row locks. A cancellation that waited on the replaced row finds nothing to
  cancel and returns 404, and the page then shows the renewed authorization. In no race are two
  authorizations left pending, and no race starts an extra run.

## Verification

- `tests/integration/review-knowledge-omitted.api.test.ts`: clean run, visible correction (no
  receipt, transition, summary or dependent start), invalidation, restricted successor, no run
  named, another run, negative paths, and both lock orders plus concurrent races.
- `tests/integration/intent-renew.api.test.ts`: form and API renewals with all three terms and a
  pinned earlier attempt carried to the run, an ineligible source, a term the employee lost,
  races against cancellation, replacement and consumption, a stale version, another tenant,
  auditor and out-of-range expiry.
- `apps/web/src/app/run-terms.test.ts`: the Renew body and kept-term wording.
