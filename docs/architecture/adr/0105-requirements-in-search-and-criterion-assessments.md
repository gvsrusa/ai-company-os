# ADR-0105: Requirements in tenant search, and per-criterion assessments on acceptance receipts

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, contracts, database, web
- **Amends:** ADR-0052 (tenant record search), ADR-0095 (identifier search), ADR-0073 (acceptance
  receipts), ADR-0099 (reviewer-cited requirement coverage)
- **Requirements:** NFR-002 (tenant isolation), WORK-004 (requirements traceability), WORK-002
  (task outcome)

## Context

1. **Requirements could not be found from the palette.** A founder discussing `REQ-12` had to
   remember its project and open the project's requirement list, which stops at 500 rows. Keys
   are project-local (`UNIQUE (tenant_id, project_id, key)`), so two projects can each have a
   `REQ-12`.
2. **A receipt could not say which observation informed which criterion.** An acceptance
   receipt freezes the task's criteria and the reviewer's cited evidence (ADR-0073), but not
   the link between them. On a multi-criterion task a teammate reopening the receipt had to
   reconstruct the reviewer's reasoning.

## Decision

### 1. `requirement` search kind (`GET /v1/tenants/:tenantId/search`)

- Read action `project.read`, the same as the trace page it opens
  (`/t/:tenantId/r/:requirementId`). Kinds the caller may not read are dropped before any query.
- One SQL statement per page over `requirements` joined to its project and company through the
  composite keys, with `tenant_id` stated explicitly and RLS on top, so nothing outside the
  tenant shapes a page, its LIMIT/OFFSET or its cursor.
- `REQ-n` (case-insensitive, no leading zero) matches that key exactly in every project of the
  tenant (`seq = n`, new index `requirements (tenant_id, seq)`). It is reported as an identifier
  match (`identifier: 'key'`, `match: 'exact'`) and so ranks ahead of statement matches and of
  every other kind. The same text is also matched against statements, so a statement that cites
  `REQ-12` follows the keys.
- Statement text matches exact → prefix → contains with LIKE metacharacters escaped.
- A full record id matches that requirement's id only.
- Superseded requirements are found only by their exact key or id (historical references stay
  useful) and are never statement matches. Results carry `requirement: { key, status }`; the
  palette labels the row `REQ-n: statement`, names company and project, and says
  "Superseded: kept for history".
- Ties order by most recently changed, then id (stable across calls), and page with the
  existing HMAC-bound offset cursor and bounds (`limit` ≤ 25, offset < 100, 2 s statement
  timeout). The 500-row list cap does not apply.

### 2. Per-criterion assessments (`TaskTransitionRequest.criterionAssessments`)

- Optional, acceptance only. Each item names a criterion by its zero-based `position` and its
  exact `criterion` text in the version being accepted (If-Match still decides the version), and
  is either `supported` with one or more `evidenceIds`, or `unassessed` with none. When given,
  every criterion of that version is listed exactly once. One evidence record may support
  several criteria.
- `evidenceIds` must be among the acceptance's own `evidenceIds` (already checked to belong to
  the task, its runs or its pull requests). Evidence of another tenant, another task or another
  receipt is 400 `validation_failed` at `criterionAssessments.i.evidenceIds.j`. Every check runs
  before the transition, receipt, citations or routing-quality sample are written, and the whole
  acceptance is one transaction.
- Migration 0092 stores them in `task_acceptance_criterion_assessments` (one row per criterion)
  and `task_acceptance_criterion_evidence`. Both have ENABLE+FORCE RLS with active-member read
  and insert policies, and inserts must be by the current user. Both are immutable. The evidence
  row's foreign key is `(tenant_id, transition_id, evidence_id)` on `task_transition_evidence`,
  so only a citation of the same acceptance can be named. Insert triggers check that the receipt
  is a reviewed one, written by the same reviewer in this transaction, and that
  `acceptance_criteria ->> position` equals the stored text. A deferred constraint trigger
  checks at commit that every criterion is assessed and that each supported one names evidence.
- `AcceptanceReceipt.criterionAssessments` and the requirement trace's
  `acceptance.criterionAssessments` return them in criterion order, or `null` when none were
  recorded: the reviewer gave none, the capability-delivery workflow accepted, or the receipt
  predates this ADR. The UI then shows "Criterion assessment not recorded." The assessment is
  presented as the reviewer's judgement, not as a verified result.
- The ADR-0099 classification and counts (`cited`, `acceptedWithCitedEvidence`) are unchanged.
  They still describe the task-level citation, whether or not criteria were assessed.
- Web: the Accept dialog adds an opt-in "Record which evidence supports each criterion". Under
  each criterion the reviewer ticks the cited evidence. A criterion with nothing ticked is sent
  as `unassessed`. The form refuses ticked evidence that is not also cited. The pull-request
  default stays the latest run's own pull request, otherwise "none".

## Consequences

- `SearchKind`, `SearchIdentifier` (`key`) and `SearchResult.requirement` are additive contract
  changes. Clients that switch exhaustively on them must add the new cases.
- Assessments cannot be edited or added after acceptance. A corrected assessment needs a new
  review cycle (rework and accept again), which writes a new receipt.
- No backfill: earlier receipts read as "not recorded", which is what they captured.
