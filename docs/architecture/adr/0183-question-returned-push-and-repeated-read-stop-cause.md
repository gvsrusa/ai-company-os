# ADR-0183: "Question returned" push and the repeated workspace read stop cause

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** worker (push planning), api (notifications, search), contracts, database, web
- **Amends:** ADR-0168 (review question delivery), ADR-0178 (Return to reviewer), ADR-0162 (run
  finder "Stopped because"), ADR-0169 and ADR-0177 (repeated workspace read)
- **Requirements:** WORK-002, RUN-012, NFR-002
- **Decision maker:** founder (pre-approved implementation, 2026-11-29)

## Context

1. **A returned question was silent.** ADR-0178 puts a question its teammate returned back on the
   reviewer's review row and records `TaskReviewQuestionReturned`, but the push planner only knew
   the asked and answered events. A reviewer waiting on someone else could miss that the decision
   was theirs again.
2. **Repeated reads were unfindable.** The worker records `repeatedRead` (tool, path, cited event
   sequences) on the terminal event of a run stopped for reading the same unchanged page again,
   in a row (ADR-0169) or in a two-page cycle (ADR-0177). The run finder's "Stopped because"
   recognized four structured causes and filed these runs under `unavailable`.

## Decision

### 1. "Question returned" (`review_returned`)

- Migration 0166 widens the push kind constraints (from 0151's lists) with `review_returned`
  (subscriptions may ask for up to 16 kinds). It is about one stored question
  (`record_type = 'review_question'`), episode `review_returned:<question>`. A question is returned
  at most once, so the existing unique (subscription, episode) alerts each subscription at most
  once per return; a replayed event plans nothing new. No existing subscription gains the kind; in
  the opt-in control it is off unless chosen ("Review questions returned to you").
- Planning (`apps/worker/src/push-plan.ts`): `TaskReviewQuestionReturned` plans a delivery for the
  reviewer who asked only (their opted-in subscriptions), only while the question is still open and
  returned and the task is still in the very review it was asked in with that reviewer. An asked
  question already returned when its asked event is relayed plans no "Question for you".
- Sending (`reviewReturnAlert`, the same shape as `reviewAnswerAlert`): before every send and
  retry, and for "Open current action", the sender rechecks as the subscriber their active
  membership and `task.review`, that the question is still open and returned (not asked again of
  someone else, withdrawn or ended), that they asked it, that the task is still in that review with
  them as its named, eligible reviewer, and the episode; then the live opt-in right before the
  request. A redirection, acceptance, withdrawal, reassignment or suspension in between means
  nothing is sent.
- The lock screen says "A teammate returned your review question to you in <company>." and the
  click opens the exact question (`#review-question-<id>`), where "Ask someone else" is. The
  teammate's reason stays in the authenticated discussion: never in the event, delivery or payload.

### 2. "Stopped because: Repeated workspace read" (`repeatedRead`)

- `RUN_STOP_CAUSES` gains `repeatedRead`, classified from the failed run's terminal event only: a
  `RUN_FAILED`/`BUDGET_EXHAUSTED` whose payload's `repeatedRead` is a JSON object. A string or
  other shape stays `unavailable`, as does a free-text reason alone; a cancelled run is never
  classified, whatever its earlier events or terminal payload say.
- `SearchRunStop.read` (`path`, `cited`), null for other causes: the cited sequences are validated
  (integers within the event column's range, distinct, recorded order) and bounded to
  `RUN_STOP_CITED_MAX`; each is resolved to its inspector place within that run, or `place: null`
  when the run never recorded it. The path is shown as text only (bounded to 1024 characters).
- The cause filter is in the same WHERE as text, state and project, before the keyset and LIMIT;
  the existing cursor binding (tenant, reader, filters, cause) is unchanged. The search reads
  stored rows only: no workflow or provider operation.
- Web: the finder's Stopped because offers "Repeated workspace read"; a result names the path and
  the cited reads and opens the run's Why it stopped (which links each read) when any cited read
  was recorded, else the terminal event.

## Consequences

- No new table. Existing rows satisfy the widened constraints; `SearchRunStop` gains a required
  nullable `read`.

## Tests

`integration/review-returned-push.api.test.ts` (two devices, replayed return events, return then
immediate redirect/acceptance/withdrawal/reassignment/suspension, the same before a retry, opt-out
before the retry, an arranged delivery for an unreturned question, another tenant),
`integration/run-stop-repeated-read.api.test.ts` (consecutive reads, alternating pages across
projects, cited reads on an older inspector page, a cancelled run with earlier repeated reads,
malformed and legacy payloads, the bound, cursor reuse after a cause or tenant change, no workflow
or provider call), `integration/run-stop-cause-search.api.test.ts`.
