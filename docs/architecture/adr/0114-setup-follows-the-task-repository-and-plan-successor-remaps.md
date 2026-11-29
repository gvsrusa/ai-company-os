# ADR-0114: First-run setup follows the selected task's repository; plans repaired against an agreed successor

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api, contracts, database, web
- **Amends:** ADR-0098 (first-run pairing), ADR-0103 (plans against requirements), ADR-0106
  (pair scan continuation), ADR-0108 (next task after a cancelled attempt), ADR-0111
  (requirement successors)
- **Requirements:** NFR-002 (tenant isolation), RUN-013 (first coding run), WORK-004
  (requirements traceability)

## Context

1. **The checklist described one repository and offered a task on another.** Steps 1–4
   (application, repository, verification, GitHub connection) chose a verified, usable
   repository across the whole project before the pair scan chose a task. In a project with two
   repositories the founder could see "verified, connected" for repo A while the start button
   was for a task on repo B, which was never verified or whose connection was revoked.
2. **A reviewed plan could not move to an agreed successor.** ADR-0111 names the successor of a
   superseded requirement on the plan, but ADR-0103 lets a task map only to requirements
   snapshotted for the draft. The founder could drop the stale mapping, but could not keep the
   edited task and map it to the replacement everyone had agreed.

## Decision

### 1. Steps 1–4 follow the task the checklist is about

- Once a task is chosen, the repository steps are judged on that task's own `repository_id`:
  the run the delivery steps follow (`run`), the task asked for with `?task=` (`requested`), the
  pair the scan found on any page, including after "Check more pairs" and after a cancelled
  attempt (`pair`), or the ready task offered when no scan ran (`ready_task`). Before any task
  the project-wide discovery stays (`project`: verified on an active connection first).
- `CodingSetup.repositoryBasis` `{ source, taskId, taskTitle, repositoryId }` says which (optional
  for older clients). Evidence names the task ("… changes acme/shop-b, registered on shop web");
  the verification and connection steps link the task or repository, and the next action is the
  existing permission-aware one for that repository (`verify_repository` on that repository,
  `connect_github`), so an auditor sees the same facts and "Owners, admins and members can: …".
- `ready` is only true when the task's own repository is verified and usable. Nothing is stored;
  the checklist stays a read of current records.

### 2. The start rechecks the repository it was shown

- `CodingSetupSubject.repositoryId` is set on `start_run` and `choose_task` targets. The web
  start link carries `?repo=`, and the task page start form sends `RunStart.expectedRepositoryId`
  (the checklist's, else the repository the page rendered; `null` for none).
- `POST /v1/tasks/:taskId/runs` locks the task row (as `createRun` does) and refuses with `412
  precondition_failed` when the task's repository is no longer the expected one. Omitted, the
  start behaves as before. All other readiness checks still run in `createRun`.

### 3. "Use agreed successor" (`POST /v1/plan-drafts/:draftId/successor-remaps`)

- `task.write` (owners, admins, members; auditor 403, other tenant 404). `If-Match` on the draft
  (412 stale, 428 missing); only a ready draft (409). Body `PlanDraftSuccessorRemap`
  `{ predecessorId, successorId, taskKeys }` (strict; 1–30 distinct keys).
- The predecessor must be in the draft's snapshot (400). The successor is read `FOR SHARE` and
  must be the requirement whose `replaces_id` is the predecessor, in the draft's project, and
  `agreed` (409 `plan_requirement_unavailable`; another project's same-key requirement, another
  tenant's id and an unrelated one read alike). Each task must map to the predecessor now (400).
- Migration 0101 records the decision in `plan_draft_requirement_amendments` (immutable, ENABLE +
  FORCE RLS on `auth.current_tenant_id()` and `auth.is_active_member()`, composite FKs to the
  draft, the snapshot row and the requirement): predecessor, successor id/key/version/statement
  as agreed then, task keys, actor and the draft version amended. A trigger rechecks those facts
  at insert. The chosen tasks' `requirement_ids` swap predecessor for successor; the draft
  version increases; `plan_draft.requirement_remapped` is audited. The planner's snapshot
  (`plan_draft_requirements`) is never changed.
- `plan_draft_tasks.requirement_ids` may now name a snapshot requirement or a successor amended
  for that very task (trigger). The editor (`PATCH`) accepts the same; other tasks still cannot.
- Apply rechecks, under the same `FOR SHARE` lock as before, that every mapped requirement is an
  agreed requirement of the project, and that a mapping outside the snapshot is backed by an
  amendment for that task. A second supersession that commits first refuses the whole apply
  (zero tasks, dependencies or links). Links created earlier for the predecessor (and the
  receipts and trace that cite it) stay on it.
- `PlanDraft.amendments` lists the remaps; `PlanDraftRequirement.replacedBy` gains the
  successor's `statement` and `version`, so the dialog shows both statements.

### UI

- Set up coding: a line under the intro names the task the repository steps follow.
- Plan review: each task that maps to a superseded requirement with an agreed successor has
  **Use agreed successor**, a dialog with the snapshot statement and the agreed successor's,
  and checkboxes of every task that maps to the predecessor (that task pre-checked). Remaps are
  listed under the requirements; a draft successor reads "must be agreed before tasks can use
  it".

## Consequences

- Setup no longer looks ready because some other repository is fine; a founder with two
  repositories is sent to repair the one the task needs.
- A plan reviewed against a requirement that changed can be kept and applied against the agreed
  replacement, with a record of who decided it at which version, while history stays on the
  original requirement.
- Until migration 0101 runs, reading a draft with requirements fails (it reads amendments);
  drafts without requirements do not read the table.

## Tests

`integration/first-run-repository-basis.api.test.ts` (verified A with unverified B, two
connections, local git beside GitHub, next scan page, next task after cancellation, auditor,
other tenant, repository changed before start → 412),
`integration/plan-successor-remap.api.test.ts` (one of two tasks remapped, draft successor,
dropped requirement, same-key requirement of another project, auditor/other tenant/stale/missing
If-Match, concurrent editors, a second supersession racing apply and remap, snapshot unchanged,
history kept), `contracts/src/planning.test.ts`.
