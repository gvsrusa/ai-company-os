# ADR-0178: Review question search, Return to reviewer, and no answer push after Mark seen

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api (work, operations, search, notifications), contracts, database, web
- **Amends:** ADR-0163 (review questions), ADR-0168 (review question delivery), ADR-0172 (answers
  ready, ask someone else), ADR-0142 (delivery explanation), ADR-0052 (palette search)
- **Requirements:** WORK-002, NFR-002
- **Decision maker:** founder (pre-approved implementation, 2026-11-29)

## Context

1. **An old answer could not be found.** The task discussion keeps every review question and
   answer, but once a task left My Work the only way back to an answer was to remember the task.
   The palette had no review question result.
2. **The person asked could be the wrong person.** "Ask someone else" (ADR-0172) needed the
   teammate to lose eligibility. An active teammate who knew someone else should answer could only
   leave the question unanswered.
3. **A seen answer could still alert another device.** The reviewer's per-reader "Mark seen"
   cleared My Work, but a pending or retried "Answer ready" push to their phone was still sent.

## Decision

### 1. Review questions and answers search

- `GET /v1/tenants/:tenantId/review-question-search?q=&projectId=&status=&limit=&cursor=`
  (`ReviewQuestionSearchQuery` / `ReviewQuestionSearchPage`), under `project.read`: the task
  discussion's own read. Rows are read as the caller under RLS, joined to the same task, so a
  result exists exactly when `GET /v1/tasks/:taskId/review-questions` shows that question to them.
- `q` (2–200 characters) matches stored question or answer text literally (LIKE metacharacters
  escaped). One result per question, `matched: question | answer | both`, with a plain-text excerpt.
- The project (resolved under RLS; another tenant's is 404) and status filters and the keyset are in
  the WHERE, before ORDER BY and LIMIT. Order: question `created_at` DESC, then id DESC. The cursor
  is the exact timestamp text and id, HMAC-bound to tenant, reader, lowercased text, project and
  status; any other search refuses it (`invalid_cursor`).
- Each result names the task, company and project, status and dates, the review episode it was
  asked in (`reviewTransitionId`, `reviewStartedAt`, `current`) and the redirect links
  (`replacesQuestionId`, `replacedByQuestionId`), and whether it was returned. The return reason is
  not read.
- Web: the palette's "Review questions and answers" mode (project and status filters, Show more).
  A result opens the exact question on the task page (`#review-question-<id>`; the History tab for
  an earlier review). Opening it records nothing, so the reviewer's explicit Mark seen is kept.

### 2. Return to reviewer

- Migration 0161 adds `task_review_questions.return_reason` (1–500) and `returned_at`, set together
  by a guard: once, only by the question's assignee as themselves, only while the question is open
  and the task is still in that very review with that reviewer. A returned question is never
  answered (guard). The 0155 successor guard is redefined to also accept a returned question (same
  review, reviewer, citation and text, withdrawn in that transaction, someone else, one successor).
- `POST /v1/review-questions/:questionId/return` (`ReviewQuestionReturn`: `reviewTransitionId`,
  `reason`), under `task.write`. Lock order: the task, then the question, as `ask`, `redirect` and
  task transitions. Refusals: not the assignee 403; other tenant 404; a form from another review
  412 `review_changed`; closed 409 `review_question_closed`; already returned 409
  `review_question_returned` (also an answer to a returned question).
- The question stays `open`, so it still ends with its review. It leaves the teammate's My Work
  (`review_question` items exclude returned questions). The reviewer's `task_review` row lists it
  under `needsAnotherTeammate` with reason `returned`. The existing redirection then sends the
  same question and citation to someone else; only the replacement can answer.
- The reason is shown only in the task discussion (`ReviewQuestion.returned`). Events
  (`TaskReviewQuestionReturned`), audit metadata, My Work rows and notifications never carry it.

### 3. No "Answer ready" push after Mark seen

- In the sender, after every existing check and the live opt-in, right before the request, a
  `review_answer` delivery looks up the reviewer's own read mark for the exact tenant, question and
  reader (`reviewAnswerSeen`, under their RLS). A committed mark skips the delivery (`already
  seen`), on every device and every later attempt, retries included. A delivery already handed to
  the push service keeps its recorded outcome.
- The check is only in sending. `reviewAnswerAlert`, which also resolves "Open current action",
  is unchanged, so an alert already shown still opens its authorized discussion.
- Delivery history gains the state `skipped_already_seen` ("Already seen").

## Consequences

- No new table. Existing rows have no return, which satisfies the new check.
- The search scans the tenant's review questions with ILIKE under a 2 s statement timeout. A
  trigram index can be added if volumes grow.

## Tests

`integration/review-question-search.api.test.ts`, `integration/review-question-returns.api.test.ts`,
`integration/review-answer-seen-push.api.test.ts`, `apps/api/src/notifications/delivery-explanation.test.ts`.
