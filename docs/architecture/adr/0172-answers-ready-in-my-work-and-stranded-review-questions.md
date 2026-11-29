# ADR-0172: Answers ready in My Work, and asking someone else when a review question is stranded

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api (work, operations), contracts, database, web
- **Amends:** ADR-0163 (review questions), ADR-0168 (review question delivery), ADR-0051 and
  ADR-0138 (work queue)
- **Requirements:** WORK-002, NFR-002
- **Decision maker:** founder (pre-approved implementation, 2026-11-29)

## Context

1. **An answer had no place in My Work.** The teammate asked gets a `review_question` item. The
   reviewer can opt in to an "Answer ready" push (ADR-0168), but nothing in My Work showed it. A
   reviewer without push, or one who missed the alert, saw an ordinary review and did not know the
   evidence discussion had moved on.
2. **A question could be stranded.** A reviewer can ask an active teammate who is later suspended,
   leaves, or moves to a role that cannot write. Delivery to them is suppressed and they cannot
   answer. The only way out was to withdraw the question and type it again for someone else. That
   lost the link between the two questions.

## Decision

### 1. Answer ready on the review's one row

- `WorkQueueItem.reviewQuestions` (optional) is added to a `task_review` item when the caller is
  the task's **named** reviewer (`reviewBasis = named_reviewer`). `answers` lists answered
  questions the caller asked in the review the task is in now that they have not marked seen.
  `needsAnotherTeammate` lists open questions of that review whose teammate can no longer answer
  them (see 2). The item is still one per task: several answers are grouped on that one row, and
  queue counts and pages are unchanged.
- Eligibility is derived on every read from the question (answered, asked by the caller), the
  task (in review, the caller its reviewer, its latest move into review is the question's), and
  the caller's authority now (the review rule's named basis). Ending the review, a reassignment, a
  later review with the same person, or the reviewer losing review authority (suspension, role)
  removes the answers from every row. Nothing is stored per row. The one-record lookup
  (`WorkQueueService.item`) uses the same code path, so push send-time checks see the same item.
- Only the question id, teammate, kind of cited record and answer time are returned. The answer
  text stays on the task page. Each answer links to `#review-question-<id>` on the task page.
- **Mark seen** (`POST /v1/review-questions/:questionId/answer-seen`, `task.review`) records a
  per-reader mark in `task_review_answer_reads` (migration 0155), keyed by the immutable question
  id. Only the reviewer who asked may mark an answer, and only while it is current (otherwise
  `409 review_question_closed`). An open question is `409 conflict`. A repeat, including two tabs
  at once, inserts nothing (`ON CONFLICT DO NOTHING` on the primary key) and returns the first
  `seenAt`. Rows are immutable; a person reads and writes only their own (RLS). Opening My Work or
  receiving a push writes nothing.

### 2. Needs another teammate, and Ask someone else

- `ReviewQuestion.stranded` is the reason the teammate of an open question in the current review
  can no longer answer: `not_a_member`, `suspended`, `invited` or `role_cannot_answer`. The
  reason comes from the teammate's membership now, using the same active owner/admin/member rule
  that `ask` applies.
- `POST /v1/review-questions/:questionId/redirection` (`task.review`, body
  `{ reviewTransitionId, assigneeUserId }`, 201) runs in one transaction. It takes the task lock
  first, then the question row lock, in the same order as `ask` and task transitions. It checks:
  the form's review is the review the task is in (`412 review_changed`), the question is still
  open (`409 review_question_closed`), the caller is its reviewer and the task's named reviewer
  (`403`), and the teammate is still stranded (`409 review_question_not_stranded`). The new
  teammate must be an active owner, admin or member other than the reviewer and the stranded
  teammate (`409 review_teammate_ineligible`; another tenant's member is not found under RLS and is
  refused the same way). It then withdraws the original and inserts a successor with the same
  review, reviewer, citation and text, and `replaces_question_id` set to the original.
- The original keeps its teammate, text and history (`withdrawn`, ended by the reviewer). The
  successor is a new question. Its id gives it a fresh notification episode, and the existing
  `TaskReviewQuestionAsked` event plans a "Question for you" push for the new teammate.
  `ReviewQuestion.replacesQuestionId` and `replacedByQuestionId` link the two in the history.
- **All or nothing.** If the new teammate already has an open question about that record in this
  review (the 0146 one-open-question index), the insert fails and the whole transaction rolls
  back, including the withdrawal (`409 conflict`). No refusal withdraws the original.
- **Database rules** (migration 0155, `task_review_question_successor_guard`): a successor is
  accepted only for a question of the same task, review, reviewer, citation and text that was
  withdrawn in the same transaction (`ended_at >= now()`). Its teammate must no longer be an
  active writer, and the successor must go to someone else. Each question has at most one
  successor (a unique index). `replaces_question_id` never changes. The 0146 guard still checks
  the review and the new teammate.
- **Races.** If an answer lands first, the redirection finds the question answered and refuses. If
  the redirection lands first, the answer finds it withdrawn and refuses. If the review ends
  first, the trigger ends the original and the redirection refuses. If the redirection lands
  first, the end of the review ends the successor.

### Web

- My Work (Home "Needs attention"): a review row shows one **Answer ready** line per answer. Each
  line links to that answer and has a compact **Mark seen** action. A stranded question shows a
  **Needs another teammate** line, naming why, with an **Ask someone else** link to the question.
- Task page: a stranded question's badge reads **Needs another teammate**. For its reviewer the
  question offers **Ask someone else**, a teammate picker that sends the same question again. A
  withdrawn original reads "Withdrawn and asked again of X". The successor reads "Asked again in
  place of the question to Y".

## Consequences

- A reviewer without push still sees every current answer exactly once per question until they
  mark it seen. A mark is never shared with another reader and grants nothing.
- Redirection keeps an audit trail: `task.review_question_redirected`, with the original,
  successor, and from/to teammates, plus the usual `task.review_question_asked` for the
  successor. Question text stays out of events and audit metadata.
- Push delivery is unchanged. A mark does not suppress an "Answer ready" push that is still
  current, and opening a push records no mark.

## Verification

`tests/integration/review-question-follow-ups.api.test.ts` (real PostgreSQL and Keycloak) covers:

- two answers on one row, with one marked seen and the other kept;
- the same mark from two tabs, and that reading marks nothing;
- the reviewer the only one who can mark, other tenants getting 404, and the runtime role unable
  to forge or delete marks;
- no obsolete answers after acceptance, reassignment, suspension or a later review;
- redirection of a suspended teammate's question, refusing self, the same teammate, another
  tenant's member, an auditor, a stale review, a non-reviewer and a duplicate successor, with the
  original kept open each time;
- only the replacement able to answer, and the history readable;
- races with an answer and with acceptance.
