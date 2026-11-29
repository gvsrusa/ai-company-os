# ADR-0111: Requirement successors, and criterion coverage on the requirement trace

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, contracts, database, web
- **Amends:** ADR-0030 (requirement trace), ADR-0099 (reviewer-cited requirement coverage),
  ADR-0103 (plans against requirements), ADR-0105 (per-criterion assessments)
- **Requirements:** NFR-002 (tenant isolation), WORK-004 (requirements traceability)

## Context

1. **A superseded requirement did not say what replaced it.** The edit form offered
   "Superseded: replaced or dropped" as a plain status, and the API told people to create a new
   requirement to change an agreed statement. Nothing connected the two. Someone opening an old
   task, a requirement or a failed plan could not tell which requirement to use next, or why the
   old one closed.
2. **The trace counted task-level citations only.** ADR-0105 records `supported` or
   `unassessed` per criterion. The requirement summary still counted only whether each
   acceptance cited evidence (ADR-0099). An accepted task could look covered while its reviewer
   left a criterion unassessed.

## Decision

### 1. Replace or drop, with a reason (`POST /v1/requirements/:requirementId/supersede`)

- Action `requirement.write` (owners, admins, members). `If-Match` is required, and
  `Idempotency-Key` is supported. Body: `RequirementSupersede`, a strict discriminated union:
  - `{ kind: 'replace', reason, statement, rationale? }` creates the successor;
  - `{ kind: 'drop', reason }` records none.
    There is no project or company field: the successor is always created in the predecessor's
    project. Response: `RequirementSupersedeResult { requirement, successor | null }`.
- One transaction. The predecessor row is locked (`FOR UPDATE`) and its version checked. A
  replacement inserts the successor first: a new `draft` with its own `REQ-n` from the
  project's key sequence and `replaces_id` set to the predecessor. The predecessor is then
  updated to `superseded` with `supersession` (`replaced` | `dropped`) and
  `supersession_reason`, guarded by the expected version. A stale version is 412 and rolls back
  the successor too. Superseding twice is 409. Of two replacements racing on one version, the
  second waits on the row lock and then gets 412, so there is one successor and no orphan.
- `PATCH /v1/requirements/:id` no longer accepts `status: 'superseded'`. It returns 409 and
  points the caller to Replace or Drop, so every new supersession records how and why.
- Nothing moves to the successor. Links, acceptance receipts, plan-draft snapshots and task
  mappings keep pointing at the predecessor. The successor starts empty: it needs its own
  agreement, links and evidence.
- Migration 0097 (only nullable columns, so existing rows are valid unchanged):
  - `requirements.supersession`, `supersession_reason`: set together, and only on a superseded
    row (CHECK).
  - `requirements.replaces_id`: composite FK `(tenant_id, company_id, replaces_id)` to the
    predecessor, `UNIQUE (tenant_id, replaces_id)` (at most one successor), never updatable
    (not granted to `app_runtime`).
  - A BEFORE INSERT trigger requires the predecessor to be open and in the same project, and
    the successor to start as a draft.
  - A deferred constraint trigger checks at commit that a successor's predecessor is
    `replaced`, that a `replaced` requirement has a successor, and that a `dropped` one has
    none.
  - RLS on `requirements` is unchanged (ENABLE+FORCE, tenant and active member).
- Requirements superseded before this ADR have no supersession recorded. `Requirement`
  reports them as `supersession: 'unspecified'` with a null reason and no successor, and the UI
  says that both are unspecified.
- Read models:
  - `Requirement` gains `supersession`, `supersessionReason` and `replacesId`.
  - `RequirementTrace` gains `predecessor` and `successor` (`RequirementRef`).
  - `RequirementList` items gain `replacedBy`.
  - `PlanDraftRequirement` gains `replacedBy`. A plan never applies against the successor:
    apply still refuses a mapping to the superseded requirement (`plan_requirement_unavailable`,
    ADR-0103), and the draft only names the successor as the place to go next.
- Web:
  - The requirement page offers Replace requirement (a sheet: new statement, prefilled from the
    old one, plus rationale and a reason) and Drop requirement (a dialog with a reason and an
    explicit confirmation).
  - A Supersession section shows "Replaces" or "Replaced by" with links, plus the outcome and
    the reason. A superseded page with a successor says "Use REQ-n instead" under the title.
  - The project list and stale plan selections link to the successor.

### 2. Criterion coverage on the trace

- Each linked accepted task's `acceptance.criterionCoverage` is
  `{ state, criteria, supported, unassessed }`. It is derived on read from the immutable receipt
  and its criterion assessment and evidence rows (ADR-0105). The three states:
  - `assessed`: every criterion was recorded as supported.
  - `unassessed`: at least one criterion was left unassessed, whether some or all.
  - `not_recorded`: no assessment exists. Causes: the reviewer gave none, the workflow
    accepted, the receipt predates assessments, or there is no receipt at all.
- A criterion counts once however many citations support it. A citation that supports two
  criteria counts once for each.
- `RequirementTrace.criterionCoverage` totals these over every linked accepted task:
  `acceptances`, `fullyAssessed`, `withUnassessed`, `notRecorded`, `criteriaSupported` and
  `criteriaUnassessed`. A task linked to two requirements shows the same receipt, reviewer and
  counts on both traces.
- The ADR-0099 citation summary (`acceptanceCitations`) is kept unchanged alongside.
- Web: under each accepted task, a disclosure summarises its coverage, attributed to the
  reviewer ("1 of 3 criteria left unassessed, 2 supported, as recorded by …"). Expanding it
  lists each exact criterion and the cited evidence it rests on.
  - Partial or total unassessment is drawn in the warning colour.
  - A missing assessment says "Criterion assessment not recorded."
  - The section note says these counts cover the linked tasks' own criteria and do not show
    that each criterion proves the requirement.

## Consequences

- Additive contract fields. The behaviour change is that `PATCH` can no longer supersede;
  clients use the new endpoint.
- Tenant isolation is unchanged. Every read runs under `withTenantTx` with RLS, another tenant's
  requirement is 404, and evidence named on a criterion is only ever a citation of the same
  receipt.
- A dropped requirement cannot be replaced later: superseded requirements are closed. A new
  requirement can still be created and its rationale can name the old key.

## Verification

- `tests/integration/requirement-successors.api.test.ts`:
  - negative cases: auditor 403, other tenant 404, missing If-Match 428, a body naming a
    project 400, stale 412 with nothing created;
  - racing replacements leave one successor and no orphan;
  - database refusals of a cross-project, cross-tenant or half-recorded successor;
  - replace and drop, with links and receipts kept on the predecessor;
  - legacy supersessions read as `unspecified`;
  - coverage: a mixed acceptance, a wholly unassessed one, a receipt without assessments, a
    historical one, and a fully assessed one; shared evidence counted per criterion; the same
    receipt on two requirements; no cross-tenant trace.
- `tests/integration/plan-requirements.api.test.ts`: a replaced requirement in a draft names
  its successor, apply is still refused, and the successor gets no links.
