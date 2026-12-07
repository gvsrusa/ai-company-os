# ADR-0130: Stranded provider questions in an owner's My Work, and task search by acceptance criteria

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api, worker, contracts, database, web
- **Amends:** ADR-0125 (provider question handoff and push), ADR-0051 (work queue), ADR-0052,
  ADR-0095 and ADR-0120 (tenant and project search)
- **Requirements:** CAP-004, CAP-010, WORK-002, OPS-003, NFR-002
- **Decision maker:** founder (pre-approved implementation, 2026-11-29)

## Context

ADR-0125 lets an owner recover a provider question whose holder is suspended, gone, not yet
joined or in a role that cannot write the catalog. Nothing told the owner. My Work lists
questions by holder only, and push planning drops stranded questions.

Separately, the tenant search matched a task by its title only. Founders often remember the
promised behaviour, which lives in the acceptance criteria or the description.

## Decision

### 1. Owner item: "Provider question needs reassignment"

- New work-queue kind `capability_question_stranded`, given only to **owners** (not the holder).
  Admins and members do not see it. The item is computed on every call from the open question
  (`openQuestions`) and the one responsibility check `questionStranded`, through the new
  `strandedCause` helper (packages/database `capability-questions.ts`). The list, the
  single-record lookup (`WorkQueueService.item`) and the push sender all use this check.
- The item carries `question.stranded`, which holds:
  - the holder;
  - the reason;
  - the holder's open suspension, or null for other reasons;
  - when eligibility was lost, where recorded;
  - `eligibleRecipients`.

  The recipient count follows the ADR-0125 rule, now shared as
  `questionRecipients` in `apps/api/src/operations/capability-questions.ts`. The handoff picker
  uses the same function. With no eligible recipient, the detail says so: "Nobody can receive it
  now: reinstate or invite a teammate…".

- The link anchor is `question` (`#question-h`): the request's provider-question panel, where
  **Recover question** already lives. Recovering grants the owner no right to answer. Only the
  new holder answers.
- The item disappears when any of these happens:
  - **Reinstatement.** The same holder can answer again.
  - **Recovery.** A completed handoff keeps its new holder.
  - **Answer or cancellation.**

  Of two owners recovering at once, the request's version admits one (412 for the other).

### 2. Push, under the existing `capability_question` opt-in

- No new push kind. A delivery's kind stays `capability_question`. Its episode is
  `stranded:<decision>:<assignment|requester>:<suspension id | role_cannot_answer | not_a_member | invited>`.
  `queueKindOf` maps that episode to the `capability_question_stranded` queue item.
- Migration 0117 only widens `push_deliveries_record_kind_check` to accept that episode shape.
  Existing rows already satisfy it.
- **Planning** (worker `push-plan.ts`) runs on three events:
  - `MemberSuspended`: open questions held by that member, where the open suspension is the
    event's suspension;
  - `CapabilityRequestChanged`: for example, a question asked of a holder who already cannot
    answer;
  - `CapabilityQuestionAssigned`.

  A delivery is planned for active owners other than the holder.

- A replay plans nothing new. A later, separate suspension has a new suspension id, so it is a
  new episode and alerts again.
- A role change has no product path or event, so a role-loss alert is planned on the next event
  about the request. The queue item appears immediately.
- A suspended holder with no open suspension record names no episode, and nothing is planned.
- **Sending.** On every attempt the sender re-reads the owner's own item. It recomputes the
  episode from `question.stranded` and the assignment, and sends only on a match. Reinstatement,
  recovery, an answer or a cancellation during a retry's backoff stops it with no further HTTP
  attempt.
- **Payload.** "A provider question needs an owner to reassign it in <company>." The question
  text never leaves the authenticated page. The opt-in label becomes "Provider questions to
  answer or recover".

### 3. Task search by acceptance criteria and description

- Task text search reads each task's **current** row. Matches rank in this order:
  - title (exact → prefix → contains), unchanged;
  - then one of its acceptance criteria (`match: 'criterion'`);
  - then its description (`match: 'description'`).

  The new tiers rank after every title tier in the cross-kind merge (`MATCH_TIERS`).

- Each task is returned once. The first matching criterion stands for it, and a title match wins
  over both.
- An exact identifier still matches by id only.
- LIKE metacharacters stay literal (`likeEscape`). Tenant and project filters are part of the
  kind's own SELECT, applied before ranking, the per-kind cap and paging.
- `SearchResult.taskMatch` holds `{ field, criterion (1-based) | null, excerpt }`, or null. The
  excerpt is the criterion, or a window of at most 160 characters of the description around the
  match, cut at word boundaries, as plain text. The palette shows it under the label as text
  ("Acceptance criterion 3: …"). Untrusted text is never rendered as markup.
- Acceptance receipts are separate historical records and are not searched here.

## Consequences

- Owners learn about a stranded question without polling, and recovery stays the only lever:
  nobody gains authority to answer.
- The shared recipient rule removed a duplicated copy in `capability.service.ts`.
- Task search scans criteria with `jsonb_array_elements_text` and an ILIKE on the description,
  within the existing 2 s statement timeout. No new index was needed at current sizes.

## Tests

- `integration/capability-question-stranded.api.test.ts`:
  - **Suspended requester.** The item goes to both owners. A member, an admin and another tenant
    get nothing. List, kind filter and single lookup are equal. One push per owner, with generic
    text opening `#question-h`. Replays of the request change and of the suspension send nothing.
    Reinstatement clears the item. A second suspension alerts again.
  - **Demoted delegate.** The reason is `role_cannot_answer`. Two replays plan one delivery.
    Restoring the role clears the item and the delivery is skipped.
  - **Completed recovery.** It keeps its holder after reinstatement, and the owner cannot answer
    (403).
  - **Nobody eligible.** The item says so.
  - **Race.** Two owners recovering at once leave exactly one assignment.
  - **Backoff (429/503).** Reinstated, recovered, answered or cancelled: zero further sends.
- `integration/capability-question-push.api.test.ts`: updated. A question asked of a suspended
  requester now plans the owner's stranded delivery.
- `integration/task-criteria-search.api.test.ts`:
  - words unique to the third criterion find the task;
  - an exact title outranks a criterion match, which outranks a description match;
  - two matching criteria give one result;
  - an identifier still matches by id only;
  - the project filter applies before the cap;
  - `%` and `_` are literal, and markup comes back as text;
  - another tenant's identical phrase is not found;
  - editing the phrase away removes the hit.
- `apps/api/src/search/ranking.test.ts`: the excerpt windowing and the tier order.
