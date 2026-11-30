# ADR-0188: Task review question handoffs in company catch-up, and an objective for Home's first project

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api (work), contracts, web
- **Amends:** ADR-0110 and ADR-0135 (company changes), ADR-0158 (plan-review catch-up),
  ADR-0163, ADR-0172 and ADR-0178 (task review questions), ADR-0171 (Home first project)
- **Requirements:** WORK-002, NFR-002
- **Decision maker:** founder (pre-approved implementation, 2026-11-29)

## Context

1. **Task review questions were missing from catch-up.** Company "Changes since" shows
   plan-review exchanges (ADR-0158). Task review questions (ADR-0163) had search, My Work and
   pushes, but a founder back after a day away could not see who asked, answered, returned or
   redirected one without opening every task.
2. **Home's first-project form had no objective.** Home offers a company that has never had a
   project its first one (ADR-0171). Such a company can already have objectives, and the company
   page's form lets the founder link one, but Home's form did not.

## Decision

### 1. Task review handoffs in "Changes since"

- Three new entry sources are appended to the feed's source types. Appending keeps the indexes
  that existing review tokens carry. Each source is read from the question's own record
  (`task_review_questions`) and never from events:
  - `task_review_question`: the question as asked, at `created_at`. If it replaces an earlier
    question (`replaces_question_id`), it is a `task_review_redirected` entry. That one entry
    stands for the withdrawal and the new question that the redirect commits in one transaction.
    The withdrawal is not an entry of its own, so a page boundary cannot split a redirect.
    Otherwise the entry is `task_review_asked`.
  - `task_review_answer`: the answer, at `answered_at` (`task_review_answered`).
  - `task_review_return`: the return to the reviewer, at `returned_at` (`task_review_returned`).
    The database sets this once and never clears it.
- Every entry is grouped under its task (`subject` is the task). Its actor is the person who
  handed the decision on (`from`). Its detail also names the recipient (`to`), the question
  (`questionId`) and the review episode (`reviewTransitionId`). A redirect also names the
  replaced question and the teammate it had asked. `current` reports whether that review is the
  one the task is in now. The web links each entry to `#review-question-:id` on the task, using
  `?tab=history` when the review is an earlier one.
- The question, answer and return reason are never read by the feed. A review that ends or is
  reassigned leaves these entries unchanged: answered and returned times are kept, and `current`
  becomes false.
- The window, keyset order `(at, source type, id)`, project filter, task visibility (RLS) and
  per-reader review marks are the feed's own. No migration is needed: `change_reviews.source_type`
  accepts any lower-case name.

### 2. An objective for Home's first project

- When Home offers a company its first project and the caller may create projects, Home reads
  that company's objectives (`GET /v1/companies/:companyId/objectives`) and passes them to the
  existing form. The form offers an optional "Objective" selector, as on the company page.
- The project create is unchanged. The composite `(tenant, company, objective)` key refuses a
  sibling company's or another tenant's objective (404, nothing created). `onlyIfFirst` holds the
  company's create lock. The idempotency key replays a duplicate submission.
- If a teammate created the first project while the form was open, the losing submission
  creates nothing (`first_project_exists`) and Home names the winning project. Home reads that
  project's actual objective (`GET /v1/projects/:id`) and states it, or states that none is
  linked. The losing submission's objective is never applied.

## Consequences

- Founders see who holds a task review decision in the same feed as plan-review exchanges,
  without discussion text leaving the task.
- Proof: `tests/integration/task-review-changes.api.test.ts` and
  `tests/integration/first-project-objective.api.test.ts`.
