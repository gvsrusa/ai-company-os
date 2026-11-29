# ADR-0163: Provider-aware repository verification, review questions, and tracker conflict alerts

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api (work, engineering, notifications, operations), worker (push planning), contracts, database, web
- **Amends:** ADR-0037 (local git repositories), ADR-0094 and ADR-0144 (first-deliverable checklist,
  Home setup links), ADR-0061 (review rule), ADR-0058, ADR-0109 and ADR-0153 (browser push, Open
  current action), ADR-0158 (tracker conflicts in My Work)
- **Requirements:** WORK-002, WORK-003, INT-001, NFR-002
- **Decision maker:** founder (pre-approved implementation, 2026-11-29)

## Context

1. **First-run verification assumed GitHub.** The checklist's **Verify the repository** opened the
   application's Repositories tab. That tab showed a GitHub form only when the company had an
   active connection of any provider. A local git repository needs no connection, and its API
   rejects one. A GitHub repository could be offered a connection that is not GitHub.
2. **A reviewer could not ask for a second opinion and keep the decision.** A named reviewer can
   accept, send work back or hand the review on. There was no way to ask a teammate about one
   failed check or run while keeping the review.
3. **Tracker conflicts waited silently.** Round 23 put open GitHub Issues sync conflicts in My
   Work. Sync on the link stays stopped until someone opens the page.

## Decision

### 1. Verification follows the repository's provider

- The checklist's `verify_repository` action opens the exact row:
  `/a/:applicationId?tab=repositories&repo=:repositoryId#repo-:repositoryId`
  (`repositoryRowHref`). The label is **Verify local repository** for local git and stays
  **Verify the repository** for GitHub. Opening Home or following the link changes nothing.
- On the row, a local git repository gets **Verify local repository**, a form with no fields that
  posts `{}`. A GitHub repository is offered only the company's active GitHub connections. With
  none, the row links to the company's Integrations page with `application` and `repository`
  ids. That page shows **Back to the repository to verify it**, built from the ids only.
- The API was already correct, and its tests now prove it. It derives provider and company from
  the repository, refuses a connection id for local git (400), and rechecks the connection at
  submission: a connection of another company returns 404, a connection that is not GitHub or not
  active returns 409. The provider's observation decides between `verified` and `unreachable`.

### 2. Review questions ("Ask about this evidence")

- Migration 0146 adds `task_review_questions`, which is ENABLE+FORCE RLS with tenant and
  active-member policies and composite FKs to task, transition, run, evidence and memberships.
  - A question binds the task, `review_transition_id` (the task's latest move into review, from
    `task_review_transition()`), the reviewer (`= auth.current_user_id()` on insert), one teammate
    and exactly one cited record. The record is a run of the task, or evidence of the task, its runs
    or its pull requests.
  - An insert guard re-checks the review, the reviewer, the teammate (an active owner, admin or
    member other than the reviewer) and the citation.
  - At most one open question per review, teammate and record.
- States: `open`, then exactly one of `answered`, `withdrawn` or `ended`, all final.
  - Only the teammate answers, once, while the task is still in that review with that reviewer.
  - Only the reviewer withdraws.
  - Only `tasks_end_review_questions` ends a question. This is an AFTER UPDATE trigger on
    `tasks` with a narrow SECURITY DEFINER (`app.definer = review-question-end`). It ends every open
    question when the task leaves `in_review` (`review_ended`) or its reviewer changes
    (`reviewer_changed`), whoever moved the task.
  - Rows are never deleted.
- Races:
  - An answer and a rework or reassignment serialize on the question row. Either the answer
    lands first, or the answer finds the question closed (409 `review_question_closed`).
  - A later review never revives an old question: it has a different transition, and the old
    question is already ended.
- API:
  - `GET /v1/tasks/:taskId/review-questions` (`project.read`) returns every question, newest
    first, with `current` and `mayAsk`.
  - `POST` to the same path (`task.review`, named eligible reviewer only, 201).
  - `POST /v1/review-questions/:id/answer` (`task.write`, the teammate only).
  - `POST /v1/review-questions/:id/withdrawal` (the reviewer only).
  - New codes: `review_teammate_ineligible` and `review_question_closed` (409).
  - Question and answer text never enter events or audit metadata.
- My Work: kind `review_question` for the teammate, one item per open question while its review
  lasts, with link anchor `review_question` (`#review-question-<id>`). It is not pushed.
- The answer conveys no authority: acceptance and rework keep the ADR-0061 rule.
- Web: a **Questions about the evidence** section under the review panel. The reviewer gets an
  **Ask about this evidence** dialog (teammate, run or evidence, question) and can withdraw a
  question. The teammate gets an inline answer form, and the answer shows beside the cited record.
  The History tab lists every question.

### 3. Tracker conflict alerts

- New push kind `tracker_conflict`, opt-in and off unless chosen. Up to 13 kinds per subscription.
- Migration 0146 widens the push constraints:
  - `record_type = 'tracker_conflict'`;
  - episode `tracker_conflict:<conflict id>`.
- The relay plans from `TrackerConflictDetected`, only while the stored conflict is open, and only
  for active members who may `tracker.resolve` (owners and admins). This gives one delivery per
  subscription and conflict. A replayed event plans nothing new. A later conflict on the same
  link is its own episode.
- At send, retry and Open current action, the sender re-checks four things. The subscriber is an
  active member, the one-record queue lookup finds the open conflict (which needs
  `tracker.resolve`), the conflict is the episode's own, and the kind is still on.
- The text names the company only. The click opens `?tab=evidence#conflict-<id>`. Issue text and
  snapshots stay on the authenticated page.

## Consequences

- A founder with only local repositories verifies one from Home without any connection.
- If another migration later widens the push constraints, it must start from 0146's lists.
- Role loss and suspension are rechecked at send. Some membership changes also remove the
  person's subscriptions; either way, nothing is sent.

## Evidence

- `tests/integration/repository-verify-provider.api.test.ts`
- `tests/integration/review-questions.api.test.ts`
- `tests/integration/tracker-conflict-push.api.test.ts`
- `apps/web/src/components/setup-actions.test.ts`
