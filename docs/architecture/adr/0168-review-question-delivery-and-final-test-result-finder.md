# ADR-0168: Review question delivery, and finding runs by final test result

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api (work, notifications, search), worker (push planning), contracts, database, web
- **Amends:** ADR-0163 (review questions), ADR-0058, ADR-0109 and ADR-0153 (browser push, Open
  current action), ADR-0146 and ADR-0162 (run finder)
- **Requirements:** WORK-002, RUN-005, NFR-002
- **Decision maker:** founder (pre-approved implementation, 2026-11-29)

## Context

1. **A question could land in the wrong review.** The ask form sent only the teammate, the citation
   and the text. The server bound the question to whatever review the task was in at submission. A
   tab left open through rework could ask its question in a later review by the same reviewer.
2. **Questions and answers were silent.** The teammate found a question only in My Work. The
   reviewer had to revisit the task to see the answer.
3. **"Which runs produced work with failing, missing or no tests?"** is a different question from
   "why did the run stop?". A run can publish a draft pull request after failed verification and
   still succeed. The finder could only filter by state and stop cause.

## Decision

### 1. The ask form is bound to the displayed review

- `ReviewQuestionCreate.reviewTransitionId` (required) is the review the form was rendered in
  (`ReviewQuestionList.reviewTransitionId`). The web action binds it to the form.
- The service locks the task row (`FOR UPDATE`) and compares it with the task's current review
  (`task_review_transition`) before any insert. A mismatch (the review ended, or a later one began,
  even with the same reviewer) is `412 review_changed`. No question, audit row, event or delivery is
  recorded. The database trigger from 0146 still re-checks on insert.

### 2. Opt-in pushes: Question for you, Answer ready

- Two new push kinds, both off unless a person turns them on (migration 0151 widens the 0146
  constraints; a subscription may hold up to 15 kinds):
  - `review_question`: for the teammate who was asked.
  - `review_answer`: for the reviewer who asked.
- They are planned from the existing `TaskReviewQuestionAsked` and `TaskReviewQuestionAnswered`
  events. Planning happens only while the question is open (or answered) and the task is still in
  that very review with that reviewer. The delivery is for that one person's subscriptions.
- `record_type = 'review_question'`. The episode is `<kind>:<questionId>`, so the existing unique
  (subscription, episode) gives one delivery per subscription, question and kind. A replayed event
  plans nothing new.
- At send, on every retry, and for Open current action, the sender rechecks four things:
  - The subscriber is an active member.
  - For `review_question`, the queue's own one-record `review_question` item: the question is open
    and asked of them, in the review the task is in now, with the reviewer who asked.
  - For `review_answer`, which is no queue item, `reviewAnswerAlert`: the subscriber asked it, it is
    answered, the task is in that review, and they are its named, eligible reviewer.
  - The opt-in, right before the request.
- A withdrawal, reassignment, suspension or close of the review therefore suppresses an obsolete
  alert, and its click reads ended.
- The lock screen names the company only. The click opens the exact question:
  `/t/:tenant/task/:task#review-question-:id`. Question and answer text never enter events,
  deliveries or payloads.

### 3. Final test result on the run finder

- `testResult` on `GET /v1/tenants/:tenantId/run-search` takes one of `TEST_OUTCOMES` or `none`.
  A run's value is the structured `report.outcome` of its latest `SANDBOX_EXECUTED` event with
  purpose `pre-publish verification`, by event sequence, never by time. An unknown recorded outcome
  reads `unreadable_report`. A run with no such event reads `none`.
- Ordinary `run_tests` calls record other events and never count. The value is independent of run
  state.
- The filter is in the same WHERE as text, state, cause and project, before the keyset and LIMIT.
  It is part of the sealed cursor scope. An absent filter keeps earlier cursors valid.
- Every finder result carries `finalTest`: `{ result, report (inspector place), revision }`. It reads
  the existing events. There is no second results store.
- Web: the palette's Runs mode has a **Final test result** select. When it is used, a result opens
  that exact report event in the inspector and names the tested revision.

## Consequences

- An API client that asks a question must now send `reviewTransitionId`. Without it the request is
  a `400`.
- Push constraint widening in 0151 starts from 0146's lists. A later migration that widens them must
  start from 0151's lists.
- The final test result is computed per run with an indexed lateral read of `run_events`
  (`(tenant_id, run_id, seq)`), under the finder's 2 s statement timeout.
