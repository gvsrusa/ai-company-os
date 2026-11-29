# ADR-0121: Carry unstarted tasks forward to an agreed successor; keep GitHub close and reopen reports

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api, contracts, database, web
- **Amends:** ADR-0111 (requirement successors), ADR-0114 (plan successor remaps), ADR-0116
  (observed pull request state changes), ADR-0110 (company "Changes since")
- **Requirements:** WORK-001, WORK-004, INT-002, NFR-002 (tenant isolation), PRD §18 (real
  observed states only)

## Context

1. **Applied plans keep the predecessor.** ADR-0114 lets a founder remap tasks while a draft
   plan is under review. Suppose the plan is applied on Monday and the requirement is replaced
   on Tuesday. The real tasks keep their link to the predecessor (ADR-0111: nothing moves), and
   nothing connects them to the agreed successor.
2. **Closes and reopens between refreshes are lost.** ADR-0116 records state only when a
   refresh observes a change. A collaborator can close and reopen a pull request between two
   refreshes. The webhook handler verifies that delivery and records a bounded summary, but the
   founder's feed showed an open pull request and neither action.

## Decision

### 1. Carry forward (`GET|POST /v1/requirements/:requirementId/carry-forward`)

- **GET** (`project.read`) works on any requirement and returns `RequirementCarryForward`:
  - the successor and its predecessor, each with key, statement, status and version;
  - every task linked to the predecessor and not yet to the successor, each with an
    `eligibility`;
  - the decisions recorded so far.

  A requirement that replaces nothing has `predecessor: null` and no candidates.

- **POST** (`requirement.write`): body `RequirementCarryForwardCreate { taskIds }` (strict, 1–100
  ids, each named once). `If-Match` (the successor's version) is required and `Idempotency-Key`
  is supported. It runs in one transaction:
  1. The successor is locked `FOR SHARE`, so a supersession of it waits or has already
     committed. A stale version is 412. If the successor replaces nothing or is not `agreed`
     (draft or superseded), the response is 409 `requirement_successor_unavailable`.
  2. The predecessor is locked `FOR SHARE` and must be `replaced`. A dropped requirement has no
     successor, so it can never reach this step.
  3. The chosen tasks are locked `FOR UPDATE` in id order. A run start and a run intent lock the
     task the same way, so they wait or have already committed. Eligibility is decided after
     these locks are held. A task is eligible only when it is in the successor's project, is
     `proposed` or `ready`, has no `agent_runs`, no `active` run intent and no acceptance
     receipt, and is linked to the predecessor but not yet to the successor.
  4. If any task fails these checks, the response is 409 `carry_forward_task_ineligible` with a
     per-index `errors` list, and nothing is written. An unknown id, including another tenant's,
     reads exactly like a task that is not linked to the predecessor.
  5. One immutable `requirement_carry_forwards` row is written: project, predecessor and
     successor with their versions, task ids and person. Then one successor link per task, and
     the audit event `requirement.tasks_carried_forward` (event `RequirementTasksCarriedForward`).

  The response is the refreshed view. A retry with the same key replays it. A retry without a key
  is refused, because the task is already linked. Either way the task has one link.

- **History stays.** The predecessor's links, acceptance receipts and trace are untouched. So
  are the plan's snapshot (`plan_draft_requirements`) and task mapping. A carried task has two
  links.
- **No borrowed coverage.** Only unstarted tasks can be carried, and an accepted task (one with
  a receipt) never can. So this action never lends earlier evidence or acceptance to the
  successor. The successor's trace counts what happens to the task from now on.
- **Migration 0108** adds the `requirement_carry_forwards` table:
  - composite `(tenant_id, company_id, …)` FKs to the project, both requirements and the
    membership;
  - ENABLE + FORCE RLS: read by active members; insert only as oneself, as owner, admin or
    member;
  - runtime `SELECT, INSERT` only, and an immutability trigger;
  - a `BEFORE INSERT` trigger that rechecks every fact above, so no caller can record a
    different decision.
- **Web.** The successor's page has a "Tasks still on REQ-n" section:
  - Each task shows why it cannot be carried, when it cannot.
  - **Carry tasks forward** opens a dialog for writers. It requires an agreed successor and at
    least one eligible task. It shows the predecessor's statement and the successor's agreed
    statement with their versions, plus checkboxes of the eligible tasks.
  - A draft successor reads "Agree REQ-n before carrying tasks forward".
  - Recorded decisions name the person, the tasks and both versions.

### 2. Pull request close and reopen reports

- **Record (migration 0108).** The `pull_request_webhook_events` table holds one immutable row
  per verified `pull_request` delivery whose action is `closed` or `reopened`, for each tracked
  pull request it names:
  - **Bound to:** the connection, the repository, the pull request number and GitHub's delivery
    id. A composite FK `(tenant_id, connection_id, delivery_id)` points to the recorded
    `webhook_deliveries` row, and the row is unique per delivery and pull request.
  - **Report fields:** `reported_merged` (for a close, as the payload said); `sender_login`
    (kept only when it matches GitHub's login grammar, otherwise null); `reported_at` (the
    payload's `pull_request.updated_at`).
  - **Receipt time:** `received_at`.
  - **Protection:** ENABLE + FORCE RLS. The runtime may only `SELECT`.
- **Write path.** `auth.record_pull_request_event` (SECURITY DEFINER, `app.definer = 'webhook'`)
  runs in the same transaction as `auth.record_webhook`, and only for a newly recorded delivery.
  It writes only when:
  - that delivery exists for the connection with event `pull_request`;
  - its stored summary names the same action, repository and number;
  - the repository is connected through that connection, matched by full name (case-insensitive)
    and by GitHub's repository id when both are known;
  - the connection is active.

  A replayed delivery is a duplicate, and nothing is written for it. An invalid signature is
  401 and writes nothing at all. An unrelated repository, a different repository id, an
  untracked number or another action writes nothing.

- **Separate from observation.** The report never changes `pull_requests` (beyond the existing
  `needs_refresh` flag) and never writes `pull_request_state_changes`. Review receipts (ADR-0080)
  and merge requests (ADR-0079/0082) still read only the refreshed row. So a webhook alone
  cannot satisfy them, and a delayed close can never rewind a refreshed open or merged pull
  request.
- **Feed.** "Changes since" adds source `pull_request_webhook_event` with kind
  `pull_request_reported`. The entry:
  - is windowed and ordered by `received_at` under the pull request's task, so the existing
    filters, fixed upper bound and `(at, source type, id)` paging apply;
  - has actor `service` / the connection id;
  - carries detail: number, action, merged, sender, receivedAt, reportedAt, deliveryId,
    `refreshedState` and `refreshedAt` (the pull request's last refreshed read), and
    `confirmedBy`.
- **Association.** `confirmedBy` names a state change only when the evidence supports it. It is
  the first change whose read started at or after the delivery arrived; that change must have
  reached the reported state (`closed`, `merged` for a merged close, `open` for a reopen); and no
  other report of the pull request may have arrived before that read started. Otherwise it is
  null.
- **Web.** The entry reads "Pull request #N: GitHub sent “closed” / “closed (merged)” /
  “reopened”". Its note gives the receipt time, GitHub's time, the last refreshed state and when
  it was read, and whether a later refresh observed it. The Who column shows "<login> on GitHub",
  or "GitHub (sender not named)". Reports get no outcome badge, and provider text is rendered as
  plain text.

## Consequences

- A founder can link real, unstarted tasks to the requirement that replaced theirs. The record
  shows who did it and at which versions, and no history moves.
- Tasks that already ran, are authorized to run, or were accepted stay with the predecessor. To
  realize the successor, the founder creates or links new work explicitly.
- A close and reopen between two reads is now visible as two reports. The refreshed state
  remains the only state any control trusts.
- The association is conservative. A refresh that observed nothing in between, or reports that
  arrive close together, leave `confirmedBy` null rather than guessing.

## Verification

- `tests/integration/requirement-carry-forward.api.test.ts`:
  - applies a plan of two tasks, replaces the requirement, refuses the draft successor, agrees
    it, then carries one task;
  - checks both links, the record, the audit event, the unchanged snapshot and mapping, and a
    replay with and without a key (one link);
  - negative cases: auditor 403, other tenant 404, stale 412, missing If-Match 428, bad bodies
    400, an unknown id;
  - refuses run, run-intent, accepted and other-project tasks, all or nothing, with the database
    refusing them too, and no coverage on the successor;
  - races a run start (committed first) and a second supersession of the successor;
  - a dropped requirement and a requirement with no predecessor.
- `tests/integration/pull-request-webhook-reports.api.test.ts`:
  - close → reopen between two open reads: both reports appear and the state stays open;
  - replay, reversed arrival with GitHub's times, an absent or invalid sender;
  - a merged close confirmed by the later refresh, and a stale close after the merge that is not
    confirmed and does not rewind;
  - no association when another report arrived in between;
  - an invalid signature, another repository, another repository id and other actions;
  - the stored observation is unchanged, so no review or merge input moves;
  - tenant and company scope, auditor read, immutability, no runtime insert, and the definer
    refusing an unrecorded or mismatched delivery.
