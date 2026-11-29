# ADR-0148: Show whether the selected planner can run, keep a reviewed plan when its objective changes, and carry the reviewer's question with a handoff

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api (planning, operations), contracts, database, web
- **Amends:** ADR-0059 (plan drafts), ADR-0103 (generate again), ADR-0139 (plan review handoff),
  ADR-0143 (plan drafts on a private worker pool)
- **Requirements:** LIF-003, WORK-002, RUN-012, ORG-001, NFR-003

## Context

1. **The planner picker offered every active employee.** Creation checked the pool's workers and
   the execution policy; the private worker checked the route's endpoint only later, so a pool
   planner whose only route has a secret-store credential produced a draft that then failed. The
   page left out closed objectives and archived projects, but `createDraft` read the project link
   without its status, so a direct API call could still draft for an archived project or an
   achieved objective. Nothing serialized the create with a concurrent archival or unlink.
2. **An objective edit discarded a reviewed plan.** Apply refused any draft whose objective
   version differed from the one it was drafted from and told the founder to draft again, losing
   edited descriptions, selections and dependencies.
3. **A handoff said who and which version, not why.** The teammate opening the plan did not know
   which dependency, criterion or task needed a decision.

## Decision

### 1. One eligibility check for preview, create and "Generate again"

- `planEligibility` (apps/api/src/planning/plan-eligibility.ts) runs, in order: the objective
  (404); the project, of the objective's company and linked to it (a foreign, unlinked or unknown
  project is the same 404); the objective open (not `achieved`/`abandoned`) and the project not
  `archived` (`plan_scope_unavailable`); the planner active; its private pool enabled, active and
  with a worker online whose release can make a planning call (`pool_offline`,
  `pool_worker_outdated`); the execution policy allowing its routes; on a pool, the routes as the
  worker would walk them (`plan_route_unavailable` when every route has a `vault:` credential,
  which a pool never receives, or the first route that is not passed over has no endpoint); and
  the project budget (ADR-0083). Each refusal carries `extra.remedy`.
- `GET /v1/objectives/:objectiveId/plan-draft-preview?projectId&agentId` (`task.write`) returns
  `PlanDraftPreview`: the objective version, project, planner and planner version it describes,
  where the call runs, each route's state (`usable`, `skipped`, `unavailable`) with what the
  platform knows, `eligible`, and the first `blocking` reason with its remedy. It runs in a
  `READ ONLY` transaction without locks: no draft, hold, job or provider request. An `env:`
  credential is reported as set by the pool host and unverified, never as verified.
- `createDraft` (and so `retryDraft`) calls the same function with the objective and project
  rows `FOR SHARE`: an archival, unlink or objective change committed first is seen, and one that
  comes later waits for the create to commit. The worker's own final checks and the one-lease
  rule for a dispatched private planning call (ADR-0143) are unchanged.
- Web: the draft form shows the verdict under the planner select for the selected project and
  planner (a response for an earlier selection is dropped; a failed read says so and is never
  shown as ready). Submitting is still checked by the API.

### 2. Review objective changes

- Migration 0131 adds `plan_draft_objective_confirmations` (ENABLE+FORCE RLS, member read,
  insert as oneself with planning role, immutable, composite FKs). A row records the draft version
  reviewed, the objective revision the plan served before and the one it serves now, the
  objective title and description confirmed, the person and the time. A trigger accepts it only
  while the draft is ready at exactly that version, the objective is open at exactly that version
  and text, `from` is the revision served now, and the project is linked and not archived.
- `POST /v1/plan-drafts/:draftId/objective-confirmations` (If-Match, `task.write`,
  `PlanDraftObjectiveConfirm { fromObjectiveVersion, toObjectiveVersion }`): stale draft, a plan
  confirmed since, or an objective changed again since the comparison is 412; a closed objective,
  unlinked or archived project, or a draft that is not ready is 409. The draft's version moves on;
  the planner's snapshot (`objective_title`, `objective_description`, `objective_version`) is
  never changed, so what the planner saw stays readable. No task, no model call.
- `PlanDraft` gains `plannedObjective`, `servesObjectiveVersion` and `objectiveConfirmations`.
  Apply compares the objective (now read `FOR SHARE`) with the served revision
  (`plan_objective_changed`), refuses a closed objective, and still checks the project link,
  requirement mappings and dependency graph in its transaction. The queue item explains the
  review. Web: **Review objective changes** on a ready draft compares the served text with the
  current objective and confirms it; confirmations are listed on the plan.

### 3. "What needs review?" on a handoff

- `plan_review_assignments.note` (1–1000 characters, nullable, insert-only like the row).
  `PlanReviewHandoff.note` is optional trimmed plain text; it is written with the handoff in the
  same insert, under the draft row lock, so a losing racer's note is never attached. The view
  returns the current assignment's note with its author, time and draft version; the web labels it
  as referring to an earlier plan version after an edit and renders it as text. The note is not
  in the event payload, audit metadata, notifications or planner input (the audit records only
  `hasNote`). Permissions and suspension routing are unchanged.

## Consequences

- A plan whose objective changed can be kept without a new model call, by an explicit, recorded
  human decision; drafting again remains available.
- Three new error codes: `plan_scope_unavailable`, `plan_route_unavailable`,
  `plan_objective_changed` (all 409).
- Tests: `tests/integration/plan-scope-review.api.test.ts`.
