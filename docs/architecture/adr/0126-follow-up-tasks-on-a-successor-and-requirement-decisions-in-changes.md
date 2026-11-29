# ADR-0126: Follow-up tasks on an agreed successor; requirement decisions in "Changes since"

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api, contracts, database, web
- **Amends:** ADR-0121 (carry forward), ADR-0111 (requirement successors), ADR-0110 (company
  "Changes since")
- **Requirements:** WORK-001, WORK-004, NFR-002 (tenant isolation), PRD §18 (no fake activity)

## Context

1. **Started work stays behind.** ADR-0121 refuses to carry forward a task that ran, has a run
   authorized to start, or is past ready (accepted included), because what it recorded belongs
   to the predecessor. That left the founder a manual workaround: leave the requirement, create
   a task, come back and link it, with nothing recording that the new task follows the old one.
2. **Requirement decisions were invisible to colleagues.** "Changes since" showed runs, task
   transitions, pull request activity and provider decisions, but not that a teammate agreed,
   replaced or dropped the requirement driving that work, or carried tasks forward. The only
   record of who agreed or superseded a requirement was the audit trail. Only owners, admins and
   auditors can read the audit trail, so members could not see it.

## Decision

### 1. Follow-up tasks (`POST /v1/requirements/:requirementId/follow-ups`)

- **Who and how.** `requirement.write` (owner, admin, member). `If-Match` carries the successor's
  version (428 without it, 412 when stale). The request is idempotent with `Idempotency-Key`:
  a replay returns the same task, and the same key with another body is 422.
- **Body** (`TaskFollowUpCreate`, strict): `predecessorTaskId`, `title`, `description` and
  `acceptanceCriteria`, with the same limits as `TaskCreate`. Only these are written to the new
  task. Repository, design brief, reviewer, runs, run intents, evidence, approvals, the
  acceptance and criterion coverage stay with the original.
- **What is eligible.** The successor must replace a requirement, be agreed, and its
  predecessor must have been replaced (`409 requirement_successor_unavailable`). The task must
  be linked to the predecessor and not to the successor, and must be in the successor's project.
  It must also be one that can no longer be carried forward (`has_run`, `launch_authorized` or
  `task_state`). Otherwise the request fails with `409 follow_up_source_ineligible` and a
  `predecessorTaskId` field error. An unstarted task is told to carry it forward instead. Each
  task gets one follow-up per successor.
- **One transaction.** The successor and predecessor are read `FOR SHARE`, so a concurrent
  supersession waits or wins. The original task is also held `FOR SHARE`. The transaction
  creates a `proposed` task in the successor's project (`source = human`), links it to the
  successor, inserts the `task_follow_ups` record, and audits `task.created` and
  `requirement.task_followed_up`. All of it commits or none of it does.
- **Database** (migration 0113, `task_follow_ups`, immutable, ENABLE+FORCE RLS for active
  members; inserts need the creator to be the current user and an owner, admin or member role;
  composite tenant/company FKs). An insert trigger checks the record matches the state:
  - the successor replaces the predecessor and is agreed at the recorded version;
  - the predecessor was replaced, in the same project;
  - the original task is linked only to the predecessor and cannot be carried forward;
  - the new task is a never-run `proposed` task of the project, already linked to the successor.
    Uniqueness is one record per new task, and one per original task per successor.
- **View.** `GET /v1/requirements/:requirementId/carry-forward` now returns more per candidate:
  - the description and criteria a follow-up starts from;
  - the task's latest acceptance, from its receipt (`acceptance`);
  - the follow-up already created (`followUp`).
    The view also lists `followUps`.
- **Web.** On the successor's "Tasks still on …" section, each task that cannot be carried
  forward offers **Create follow-up task**. The dialog shows the original task, its criteria
  and its acceptance line for reference, plus the successor's statement. Title, description and
  criteria (one per line) start from the original and are edited before saving. A created
  follow-up shows as "Follow-up: <task>" on the row and as a record line with the person and
  successor version.

### 2. Requirement decisions in "Changes since"

- **Record** (migration 0113, `requirement_decisions`, immutable, readable by active members).
  It has one row per person's decision:
  - `agreed`: draft to agreed;
  - `replaced`: superseded, with `successor_id`;
  - `dropped`: superseded, nothing replaces it.
    Each row carries the actor, `from_version`/`to_version`, and the reason for a supersession.
    The service writes it in the same transaction as the change (`update`, `supersede`). An
    insert trigger requires the requirement to be in that state, at that version, in that
    project, with that reason and successor. Each requirement gets at most one agreement and one
    supersession.
- **Backfill** from the audit trail, keeping the original actor, time and versions:
  `requirement.updated` to agreed (the first such event), and `requirement.superseded` where the
  requirement records how. A supersession from before reasons were kept has a null reason.
  One whose kind was never recorded is not backfilled.
- **Feed sources.** `requirement_decision` produces the kinds `requirement_agreed`,
  `requirement_replaced` and `requirement_dropped`. `requirement_carry_forward` (from
  `requirement_carry_forwards`) produces `requirement_tasks_carried`. All are windowed on the
  record's `created_at` and filtered by the record's project. They are ordered and paged by the
  existing `(at, source type, id)` cursor under the session's fixed upper bound. The actor is the
  deciding person. The subject is the requirement (`subject.type = requirement`), and `task` is
  null.
- **One decision per replacement.** A replacement is one entry on the old requirement. It names
  the successor (id and key), the reason (null when none was recorded) and the versions. The
  successor's creation in the same transaction is not a separate entry; its later agreement is.
- **Web.** Entries group under the requirement ("REQ-n: statement", "Requirement · project")
  and link to its trace. A replacement reads "REQ-1 replaced by REQ-2", with "Open REQ-2", the
  reason and the versions. A drop reads "REQ-1 dropped; nothing replaces it". A carry forward
  reads "2 tasks of REQ-1 carried forward to REQ-2", with the task titles, both versions and
  "Open REQ-1". Reasons are rendered as plain text.

## Consequences

- A founder can create the fresh work a successor needs from the predecessor's started tasks
  without leaving the requirement. The record says which task the new one follows; nothing the
  original recorded counts for the successor.
- Members see requirement decisions in the feed. The audit trail stays restricted.
- Opening the feed or the carry-forward view writes nothing.
- A rolled-back replacement leaves no decision, no successor and no entry, because the record
  commits with the change.
- Requirement statements and task titles in feed entries are current values, not copies taken
  at decision time. Keys and versions are immutable.

## Verification

- `tests/integration/requirement-follow-ups.api.test.ts`:
  - a draft successor refuses;
  - the view carries the original's description, criteria and receipt;
  - negative cases: auditor 403, other tenant 404, stale 412, missing If-Match 428, bad bodies
    400 (blank title, a `projectId`, a bad id, 21 criteria);
  - refusals: an unknown task, an unrelated task, an unstarted task ("carry it forward") and a
    cross-project task, with no task or record written;
  - a follow-up of an accepted task: what was saved is what was sent; no runs, intents,
    evidence or receipts on the new task; one link each; the successor has zero accepted
    coverage and citations while the predecessor keeps the acceptance; audit records;
  - a replay (same body), a refusal without a key, and 422 for the key with another body;
  - a running task; immutability; the trigger refusing an unstarted or unrelated original and
    a stale version;
  - a second supersession racing the request (all or nothing);
  - a dropped requirement and one with no predecessor.
- `tests/integration/requirement-changes.api.test.ts`:
  - replace a requirement, agree its successor and carry two tasks in one operation: a member
    sees three entries with the right actor, versions, reason, keys, links and task list, and
    reading leaves requirement and task state unchanged;
  - a drop, and history without a reason;
  - a replacement rolled back after its decision was written;
  - a stale supersession;
  - equal timestamps across page boundaries at limits 1–3;
  - the project filter and another tenant.
- `tests/migrations/requirement-decisions.test.ts`: the backfill from the audit trail (first
  agreement, a replacement with its successor and reason, a drop without recorded versions, no
  row for a supersession whose kind was never recorded), FORCE RLS restored, and the trigger
  refusing records that do not match the requirement.
