# ADR-0112: Requested rework in My Work, and a record-specific queue check for push

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api, web
- **Amends:** ADR-0051 (work queue), ADR-0056 (rework feedback), ADR-0058 (browser push),
  ADR-0098 (stranded follow-ups)
- **Requirements:** WORK-002, RUN-013, NFR-002
- **Decision maker:** founder (pre-approved implementation, 2026-11-29)

## Context

1. **Requested rework had no queue item.** "Request rework" (in review → ready) returns the task
   to Ready and keeps the reviewer's note and cited evidence for the next run (ADR-0056). The
   first-run checklist could point out the missing replacement run, but My Work listed reviews,
   failures and blockers only. A successful run sent back for changes waited, unseen, until
   someone opened the task.
2. **The push sender searched pages.** Before sending, the sender asked whether the item was in
   the subscriber's queue by reading up to 20 pages of 100 items of that kind. With a larger
   backlog of the same kind, an eligible item past position 2,000 was treated as absent, and every
   retry rebuilt several pages to answer one yes/no question about one record.

## Decision

### 1. `rework_requested` queue item

- **What it is.** A Ready task's latest `in_review → ready` transition. That transition's id is
  the item's identity (`transitionId`). Nothing is stored; `operations/rework-requests.ts` reads
  it from the records on each call.
- **When it is answered.** A run queued on that feedback (`agent_runs.feedback_transition_id`,
  ADR-0056) answers it, unless the dispatch refused that run (`outcome = dispatch_failed`). A
  refused run never started, and the task went back to Ready. The item then stands again,
  stating the refusal reason (`rework.dispatchRefused`).
- **What removes it.** The item is gone in any of these cases:
  - the task leaves Ready (a start, cancellation or blocking);
  - a newer rework (a new identity) replaces it;
  - the task has an actionable failed handoff (ADR-0056). That item asks for the same start, so it
    stands in for this one, and there is never a duplicate.
- **An ordinary Ready task is never one.** That includes a task that was never sent back, and a
  rework whose run already ran (for example, the run failed and the task was retried).
- **Routing.** The item goes to the first of these who is an active member whose role holds
  `run.start`:
  1. the reviewed run's human initiator (`reviewedRunId` → `agent_runs.initiated_by`);
  2. the task's creator. This covers a missing reviewed-run id, and an initiator who cannot act.
     The detail says why.

  If neither can act, owners and admins get it (`routedFrom`, with reason `not_a_member`,
  `suspended`, `invited` or the new `role_cannot_start_runs`). This is derived on every read, so
  a reinstatement routes it back. Receiving the item grants nothing: the start re-checks
  everything.

- **What it carries.** `rework` holds the reviewer, the note (untrusted text, rendered as text),
  the reviewed run and its employee, the cited evidence and the pinned continuation pull request
  (ADR-0074). The link anchor is `rework` (`#start-run`). The task page opens its existing run
  preview from that fragment (`FormOverlay openOnHash`), with the reviewed run's employee
  preselected. The founder still chooses when to start.
- **Not pushed.** `rework_requested` is not a `PushKind`.

### 2. Record-specific queue check

- `WorkQueueService.item(scope, role, kind, recordId)` is the caller's own item of that kind for
  that record, or null. It runs the same code path as `list` (`collect`), so recipient, kind and
  record use the same predicates and routing. Each section is narrowed to the record:
  - tasks by id;
  - failed and blocked tasks, reviewer availability, failed handoffs and rework through their
    `taskId` options;
  - migrations by id;
  - plan drafts by `draftId`;
  - the live release of the deployment's own application only;
  - approvals filtered from the approval center's evaluation.
- The answer no longer depends on the size of the caller's queue.
- `PushSender` uses it in place of the page walk (`MAX_QUEUE_PAGES` is gone). Everything else
  about a send stays the same, and it runs on every attempt and every retry (ADR-0109): the
  kind opt-in, the freshness window, active membership, episode freshness, takeover and handoff
  holds, and the send-time recheck.

## Consequences

- A founder sees **Start requested rework**, with the note, evidence and continuation, in My Work
  and on the filter list. A dispatch refusal leaves exactly one actionable path: this item, or
  the failed handoff for an intent's run.
- Push correctness no longer depends on backlog size, and each delivery reads one record's worth
  of rows. One exception remains: the approval center still evaluates its whole list, then
  filters.
- Parity is tested. `tests/support/queue-parity.ts` compares `item` with every page of every
  active member's queue after each test. It is wired into the push suites for approval, review,
  failed run, blocked task, failed handoff, verification due, staging invalidation, migration
  ready, plan ready and plan failed.
- No migration.

## Tests

- `integration/rework-queue.api.test.ts` covers:
  - a two-person handoff with note, evidence and continuation;
  - an ordinary Ready task, and an answered rework;
  - a missing reviewed run;
  - a suspended initiator: to the creator, then to owners and admins, then back on
    reinstatement;
  - a demoted initiator;
  - two starters racing (one run, no item);
  - a dispatch refusal that leaves one path;
  - failed-handoff suppression;
  - a newer rework, and cancellation;
  - another tenant;
  - repeated reads that write nothing.
- `integration/push-record-lookup.api.test.ts` covers:
  - an eligible review at position 2,051, sent once;
  - during backoff: reassignment, suspension, the kind turned off, or the review decided, each
    with zero further HTTP attempts;
  - another tenant's delivery with a matching episode, which never sends.
