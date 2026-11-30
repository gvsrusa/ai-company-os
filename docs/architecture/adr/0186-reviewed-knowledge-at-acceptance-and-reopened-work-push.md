# ADR-0186: Reviewed knowledge rechecked at acceptance, and the "Accepted work reopened" push

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api (runtime transition, knowledge, notifications), worker (push planning),
  contracts, database, web
- **Amends:** ADR-0166 (Knowledge changed since this run), ADR-0173 (accepted work to revisit),
  ADR-0176 (decision key), ADR-0181 (knowledge corrections in My Work; "never pushed")
- **Requirements:** KNW-003 / KNW-009 (provenance and freshness), WORK-005 (task lifecycle),
  NFR-002 (tenant isolation)
- **Decision maker:** founder (pre-approved implementation, 2026-11-29)

## Context

The acceptance form shows "Knowledge changed since this run" for the selected run (ADR-0166). The
retrospective queue (ADR-0173, ADR-0181) lists an acceptance only when it predates the
correction. A correction made by a teammate while the form is open therefore appeared in neither
place. Separately, the reviewer whose accepted work a correction reopened had to visit My Work to
find out.

## Decision

### 1. The acceptance names what it saw, and is refused when that changed

- `RunKnowledgeChanges` gains `correctionKeys`: one opaque key (16 hex characters, a SHA-256 prefix)
  for every corrected version the run's committed receipts show it was given, as the reader may
  see it, listed or not. A key names the version and the correction a decision would bind to: the
  lineage head and whether it is invalidated, or the version's own invalidation. A version whose
  lineage has an unreadable step (a restricted successor) has no key.
- `TaskTransitionRequest.reviewedKnowledge` (acceptance only, optional for older clients) is
  `{ basis: 'run', runId, correctionKeys }` for the reviewed run, or `{ basis: 'no_run' }` for "No
  specific run". `run` must name the same run as `reviewedRunId`; `no_run` only without one. Either
  on anything but an acceptance is 400 naming the field.
- In the acceptance's transaction, after the task row lock and before any write, the run's set is
  recomputed under lock (`apps/api/src/knowledge/review-knowledge.ts`). Every received version and
  every lineage step is held `FOR SHARE`, and the set is read again until no new step appears. Any
  key now present that the form did not show is 409 `review_knowledge_changed`. Nothing is
  written: no transition, receipt, summary or event. A version that left the reader's view is no
  conflict, so a restricted successor adds neither a count nor a detectable refusal.
- A run whose searches predate receipts has no keys. Its unknown searches stay labelled as before.
  The comparison covers only recorded receipts.

### 2. Corrections are timed after their row lock

A supersession (a person's edit, or a published interface version superseding facts about earlier
versions) and an invalidation first lock the corrected rows `FOR UPDATE`. Only then do they take
their time with `clock_timestamp()`: the successor's `created_at`, or `invalidated_at`. An
acceptance holding those rows is therefore ordered with the correction:

- If the correction committed first, the acceptance sees it and is refused, unless the form already
  showed it.
- If the correction waited for the acceptance, it is timed after the acceptance committed. The
  ADR-0173 cutoff ("the acceptance predates the correction") then holds, and the retrospective
  queue catches it.

### 3. The form refreshes after every submission

The web form's knowledge panel writes `reviewedKnowledge` as a hidden field: the selected run and
its keys, `none` for "No specific run", and empty while loading. The server action refuses an
empty or mismatched value with a field error on the run select. On every form reset, which follows
each submission, the panel reads the selected run again. Anything not in the panel's first read for
that run is marked: a "Changed while this form was open" note with the number, and "New since you
opened this form" on listed versions. Versions beyond the listed page are counted and pointed to
the run page. The refusal's message is shown as the form error. Accepting again binds what is shown
now.

### 4. "Accepted work reopened" (`knowledge_reopened`, migration 0169)

- It is an opt-in push kind, which no subscription gains automatically. A subscription may now hold
  up to 17 kinds. The record type is `knowledge_item`, the corrected version.
- **Episode:** `knowledge_reopened:<version>:invalidated`, or
  `knowledge_reopened:<version>:<head>:current|invalidated`. The constraint ties the episode to the
  record. The unique (subscription, episode) gives one delivery per device and correction episode,
  however many of that reviewer's acceptances it reopened. A replayed event plans nothing. A new
  head, or an invalidated head, is a new episode, and a delivery for an earlier episode is skipped.
- **Planning:** the outbox relay plans from `KnowledgeItemSuperseded`, `KnowledgeItemInvalidated`
  and `KnowledgeItemCreated` with a non-empty `supersedes` (the automatic supersession when an
  interface version is published). It walks back from each corrected version to every earlier
  version whose lineage runs through it. It then reads the same undecided rows as the
  `knowledge_correction` item. The statement moved to `@aicos/database`
  (`knowledge-corrections.ts`) so the API and the worker share it, and it now reports each row's
  `reviewers`, the receipts' `reviewer_id`. Rows are planned only for those reviewers who are active
  members allowed to decide (`task.write`). The relay reads as the tenant's service principal,
  which reads no restricted knowledge, so a lineage with a restricted step is never planned. Only
  the acceptance's own reviewed run counts: another run of the same task never qualifies.
- **Send, retry and click:** `knowledgeReopenedAlert` reads as the subscriber, under RLS, with the
  same statement narrowed to their own acceptances. It requires all of the following:
  - the subscriber is an active member whose role may decide;
  - the whole lineage is readable;
  - at least one of their acceptances is undecided for the current correction;
  - the current correction is the one the episode names.
    The live opt-in is re-read right before the request. A teammate resolving the last relevant row,
    a restricted successor, a suspension or an opt-out therefore suppresses the delivery.
- **Payload:** the lock screen says "Accepted work you reviewed needs a look after a knowledge
  correction in <company>." The tag is `knowledge_reopened:<version>`. The click opens
  `/t/:t/c/:c/knowledge/:id?review=undecided#revisit-h`, all of the version's undecided rows. The
  shared queue item stays for teammates who can resolve them. The push path pattern (contracts and
  `sw.js`) admits `?review=undecided`.

## Consequences

- A reviewer cannot accept over a correction they were not shown. The refusal names nothing they
  cannot read.
- Corrections now carry the time they took their lock, not the time their transaction began. The
  difference is the length of a lock wait.
- The planner never alerts owners about restricted lineages; the queue still lists them for those
  who may read them.
- Another stream widening the push constraints this round must start from 0169's lists, or merge
  them.
