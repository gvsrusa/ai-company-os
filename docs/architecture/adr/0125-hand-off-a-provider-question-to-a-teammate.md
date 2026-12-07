# ADR-0125: Hand off a provider question to an eligible teammate, and push it to whoever answers

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api, worker, contracts, database, web
- **Amends:** ADR-0117 (provider questions in My Work), ADR-0058/0109 (browser push),
  ADR-0026/0039 (capability requests, CAP-010 separation of duties)
- **Requirements:** CAP-004, CAP-010, WORK-002, OPS-003, NFR-002
- **Decision maker:** founder (pre-approved implementation, 2026-11-29)

## Context

ADR-0117 gives a provider's clarification question to its original requester only: the
decision endpoint lets only `requested_by` record `clarified`. When that person is away the
provider waits. When they are suspended the question deliberately leaves everyone's queue, and
nobody can answer until they are reinstated. Nothing told the requester a question was waiting
unless they opened My Work.

## Decision

### 1. Assignments of the open question (migration 0112)

- `capability_question_assignments` is an append-only record of who answers one question. A
  question is its clarification decision (the latest `capability_decisions` row into
  `needs_clarification`). Its latest assignment names the **holder**. With none, the requester
  holds it. A later question is a new decision with no assignment, so it starts with the
  requester again.
- Each row records the decision, the request version it was made at (UNIQUE per request and
  version), the assignee, the previous holder, who assigned it, why, and `kind`: `handoff` by the
  holder, `recovery` by an owner. Assignee, previous holder and assigner are memberships of the
  same tenant (composite FKs). A trigger refuses a row unless the request is in
  `needs_clarification`, the decision is its open question and the version is current. Rows are
  never updated or deleted. RLS: ENABLE + FORCE, active members read, inserts only as the
  assigner.
- `requested_by` never changes. The requester stays the requester for cancellation, verification
  and CAP-010.

### 2. One responsibility check

`packages/database/src/capability-questions.ts` (`openQuestions`, `questionStranded`) computes
the open question, its holder and whether the holder can answer now: an active member whose role
holds `catalog.write`, the decision endpoint's action permission (passed in as `mayAnswer`; the
package does not depend on authz). The same calculation serves:

- **My Work.** The `capability_question` item goes to the holder only. It carries
  `question.requestedBy` and `question.assignment` (kind, assigner, previous holder, reason,
  time).
- **The answer endpoint.** `clarified` is accepted only from the holder. The requester is refused
  once the question was handed on.
- **Push planning and delivery** (section 4).

### 3. Handoff and recovery

`POST /v1/capability-requests/{id}/question/assignment` takes `{ decisionId, assigneeId, reason }`
(strict) and `If-Match` (the request version). `GET /v1/capability-requests/{id}/question` shows:

- the question and its holder;
- why the holder cannot answer (`stranded`);
- the assignment history;
- what the caller may do;
- who may receive it.

- **Who may assign.**
  - The holder, while they may answer (`handoff`).
  - An owner, when the holder can no longer answer (`recovery`): suspended, gone, or a role
    that cannot write the catalog.
  - Anyone else is refused (403).
- **Who may receive it.** An active member of this tenant whose role holds `catalog.write`. They
  must not be the holder or anyone who recorded a provider-side decision on the request (triage,
  clarify, accept, reject, alternative, start, review, rework, publish, schedule, consolidate).
  Anyone else is refused with `409 question_assignee_ineligible`: another tenant's user or a
  stranger fails the same membership check and learns nothing more.
- **Binding.**
  - A `decisionId` that is not the open question gives `409 question_not_current`.
  - A stale version gives 412. A missing If-Match gives 428.
  - A request not waiting on a question gives 409.
- **Serialization.** The handoff locks the request row and advances its version in the same
  transaction. An answer, cancellation or second handoff read at the old version is refused with
  412: of a racing handoff and answer, exactly one takes effect.
- **Separation of duties (CAP-010).** Anyone ever handed a question on a request answered for the
  consumer side, so they are refused provider decisions on it, like the requester.
- **Reinstatement.** Nothing is reclaimed automatically. The assignment stands until its holder
  hands it on (back to the requester, for example).
- **Audit.** `capability_request.question_assigned` records the question, assignment, kind, from,
  to, version and reason. The outbox event `CapabilityQuestionAssigned` carries ids only.

### 4. `capability_question` push (opt-in)

- `PushKind` gains `capability_question` ("Provider questions to answer"). A subscription may hold
  up to 11 kinds. No existing subscription gains it.
- **Planning** (worker push-plan): on `CapabilityRequestChanged` and `CapabilityQuestionAssigned`
  for a capability request, the open question is read with the shared calculation and planned
  only for the holder's subscriptions, and only while the holder can answer. The episode is
  `question:<decision>:<assignment | requester>`, so:
  - a replay plans nothing new;
  - a handoff is a new episode for the new holder only;
  - a stranded holder is planned nothing.

  The database constrains the kind to `record_type = 'capability_request'` and that episode
  shape. A handoff event plans no approval push.

- **Sending.** The sender checks the subscriber's own queue item through `WorkQueueService.item`
  on every attempt. The episode must still be that question in that assignment. A handoff or an
  answer during a retry's backoff therefore stops the old holder's delivery with no further HTTP
  attempt.
- **Payload.** "A provider question is waiting for your answer in <company>." The URL is the
  queue link (`/t/<tenant>/cr/<id>#step-h`). The question text never leaves the authenticated
  page.

### 5. Web

The request page shows a **Provider question** panel: the question as text, who answers it, who
requested it, and the handoff history. It offers **Hand off question** (holder) or **Recover
question** (owner, stranded holder) with a picker of eligible teammates and a reason. The
clarification step is offered to the holder only. My Work names who handed or recovered a
question to you and why.

## Consequences

- An away or suspended requester no longer stalls the provider. Each question still has exactly
  one person who may answer it, and everybody sees who that is.
- The first read of every open question joins its latest assignment (indexed by decision).
- Migration 0112 only adds a table and constraints, and widens the push checks. Existing rows
  satisfy them.

## Tests

- `integration/capability-question-handoff.api.test.ts` covers:
  - **Handoff.** The holder hands it on. Only the delegate answers; the requester (403), the
    provider (403) and a stale version (412) are refused. The requester stays `requestedBy`. A
    later question returns to the requester, and the old question id gives 409
    `question_not_current`.
  - **Refused recipients.** The provider decision-maker, another tenant's user, a stranger, the
    holder, and an auditor-role member.
  - **Refused requests.** A stale question id, a stale version (412), a missing If-Match (428),
    an extra body field (400), a non-holder (403), and an owner while the holder can answer.
  - **CAP-010.** A delegate who is an admin is refused provider decisions.
  - **Races.** A handoff racing an answer, a cancellation, and a second handoff: exactly one
    takes effect each time.
  - **Recovery.** Owner recovery of a suspended requester. Reinstatement does not reclaim the
    question. The delegate hands it back.
  - **Demoted delegate.** A delegate who loses `catalog.write` can be recovered.
  - **Database guard.** The trigger, the membership FK and immutability.
  - **Isolation.** Another tenant gets 404. Queue parity is checked across every member.
- `integration/capability-question-push.api.test.ts` covers:
  - **Notifications.** One generic notification to the requester, with no question text, opening
    `#step-h`. A replayed event plans nothing. A handoff notifies the new holder only. A
    suspended requester is planned nothing, and an owner's recovery notifies the new holder.
  - **Backoff (429/503).** Handed off, answered, reassigned back, or reassigned through to a newer
    assignment: zero further sends to the old holder, and the new holder's own delivery is sent.
