# ADR-0117: Requested-rework push, provider questions in My Work, and a one-record approval lookup

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** api, worker, contracts, database, web
- **Amends:** ADR-0058 (browser push), ADR-0112 (requested rework, record-specific push checks),
  ADR-0051 (work queue), ADR-0026/0039 (capability requests), ADR-0050 (sole approver)
- **Requirements:** WORK-001, WORK-002, CAP-004, OPS-003, NFR-002
- **Decision maker:** founder (pre-approved implementation, 2026-11-29)

## Context

1. **Requested rework was silent.** ADR-0112 put requested rework in My Work but made it no
   push kind. The person expected to restart the work learned about it only by opening My Work.
2. **Provider questions were owned by a team.** The project dashboard said the consumer _team_
   should answer a provider's clarification question, but the decision endpoint lets only the
   original requester record `clarified`. In a small team everyone saw the dependency waiting and
   assumed someone else owned it. Nothing put the question in that one person's queue.
3. **Approval pushes evaluated the whole approval center.** ADR-0112 made the push sender's
   check record-specific except for approvals: the sender built the subscriber's whole approval
   center and filtered it in memory, so one delivery grew with unrelated pending work.

## Decision

### 1. `rework_requested` is an opt-in push kind (migration 0104)

- **Opt-in.** `PushKind` gains `rework_requested` (a subscription holds up to 10 kinds). No
  existing subscription gains it. The opt-in reads "Requested rework to start".
- **Recipient calculation, shared.** The rework read model (latest in review → ready transition of
  a Ready task, not answered by a queued run, not stood for by a failed handoff) and its routing
  (reviewed run's initiator → task creator → owners/admins, while they hold `run.start`) move to
  `packages/database/src/rework-requests.ts`. The role check is passed in (`mayStartRuns`), since
  the package does not depend on authz. The API's work queue and the worker's push planner call
  the same function, so routing is decided by one calculation at planning time and again at
  delivery time.
- **Planning.** A `TaskTransitioned` (or `AgentRunFinished`) event for a task that is now Ready
  plans a `rework_requested` delivery only when that task has an open requested rework, and only
  for its recipients' subscriptions (`reworkRecipients`: the responsible person, or every active
  owner and admin who may start runs when it is stranded). The episode is the rework transition,
  `rework:<transition id>`; the existing unique (subscription, episode) deduplicates a replayed
  event, a later event about the same task, and a dispatch refusal that reopens the same rework.
  The database constrains a `rework_requested` delivery to a task record and that episode shape.
- **Sending.** The sender's existing checks run on every attempt, retries included (kind opt-in,
  freshness window, active membership, the subscriber's own queue item via
  `WorkQueueService.item`). The episode is current only while the subscriber's item is that same
  rework (`item.transitionId`). So a started replacement run, the task in review again, a newer
  rework, an actionable failed handoff, a disabled opt-in or a suspended recipient each stop a
  pending or backed-off delivery with no further HTTP attempt. A newer rework has its own episode
  and its own delivery.
- **Payload.** Generic text only: "Requested rework is waiting for you to start in <company>."
  ("Requested rework needs someone to start it in <company>." when it fell to owners and admins).
  The reviewer's note and cited evidence never leave the authenticated page. The URL is the queue
  item's own link (`/t/<tenant>/task/<id>#start-run`), which opens the task's existing run
  preview. Opening it starts nothing.

### 2. `capability_question` queue item

- **What it is.** A capability request in `needs_clarification` whose `requested_by` is the
  caller, while the caller's role holds `catalog.write`, the action permission of the decision
  endpoint. Its identity is the clarification decision that asked the question: the latest
  `capability_decisions` row into `needs_clarification`. Answering and asking again makes a new
  decision, so the item stands for the new question. Nothing is stored.
- **Never routed onward.** Only the requester gets it. A suspended requester sees nothing (RLS and
  the membership check), and no owner or admin is handed the question, because the endpoint would
  refuse their answer. Reinstatement brings it back. Answering (`clarified`) or cancelling leaves
  the state, which removes it. The version-checked decision endpoint stays authoritative.
- **What it carries.** `question`: the decision id, the question text (untrusted provider text,
  rendered as text), who asked and when, and the requester and provider projects. The link anchor
  is `answer`, which lands on the request's next-step form (`#step-h`). My Work shows **Answer
  provider question**. The item is not pushed.
- **Dashboard.** For a request in `needs_clarification`, the dashboard and blocker impact name the
  requester as the owner (`{ type: 'user' }`) with the next action "The person who asked answers
  the provider team's question", replacing the consumer team.

### 3. One-record approval lookup

- `OperationsService.approvals(scope, role, { id })` pushes the id into every approval source
  query (change proposals, access grants, capability requests, task reviews, and gated actions
  through `ApprovalsService.centerItems(trx, ctx, id)`). Only that record's decisions, run
  initiator and policy context are read. The decision logic (`canDecide`, separation of duties,
  the ADR-0050 sole-approver check, the approver-role and execute rules) is the same code as for
  the list.
- `WorkQueueService.item(…, 'approval', id)` uses it, which removes the exception recorded in
  ADR-0112. The sender re-evaluates on every attempt, so an approval decided or revoked during
  backoff is not sent. The dedicated task-review route is unchanged: approval-center task reviews
  are still replaced by the queue's own `task_review` items.

## Consequences

- The starter of requested rework can opt in to be told, without the note reaching a lock screen.
- A provider's question has one visible owner, the only person who may answer it.
- Every queue kind's push check now reads one record's worth of rows.
- Migration 0104 widens push constraints only; existing rows already satisfy them.

## Tests

- `integration/rework-push.api.test.ts` covers:
  - two real members, with one generic notification to the starter whose URL is the run preview
    and which starts nothing;
  - a replayed event, and two racing senders (one HTTP attempt);
  - planning for owners and admins only when stranded;
  - another tenant's delivery;
  - during backoff: the run started, a newer review and rework, a failed handoff, the opt-in
    disabled, the recipient suspended. Each makes zero further attempts. Parity with every page.
- `integration/capability-question-queue.api.test.ts` covers:
  - ask, answer and ask again: exactly the current question for the requester, none for the
    provider or another member, and the endpoint refusing their answer;
  - the dashboard owner;
  - an answer racing a cancellation, where only the winner takes effect;
  - cancellation;
  - suspension (nobody gets it, an owner's answer is refused) and reinstatement, with a stale
    version giving 412;
  - a role without `catalog.write`;
  - another tenant. Parity with every page.
- `integration/approval-record-lookup.api.test.ts` covers:
  - the one-record lookup equal to the filtered center for every approval kind and member, and
    parity with every page of every member's queue across both tenants;
  - separation of duties and the sole approver;
  - captured SQL (a Kysely plugin on the sender's connection) with 3,000 unrelated pending
    requests: every approval read carries the id predicate and no statement returns more than a
    handful of rows;
  - during backoff: a decided request, a revoked request, a suspended subscriber;
  - the requester never sent their own request, and the eligible sole approver sent hers;
  - another tenant.
