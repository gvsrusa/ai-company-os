# ADR-0104: Unknown run outcomes in the owner's queue, and a push when a suspension hands over work

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, database, worker, contracts, web
- **Amends:** ADR-0051 (work queue), ADR-0058 (browser push), ADR-0093 (run outcome recovery),
  ADR-0097 (owner run closure), ADR-0098 (stranded follow-ups)
- **Requirements:** RUN-004, WORK-002, ORG-001, NFR-002
- **Decision maker:** founder (pre-approved implementation, 2026-11-28)

## Context

1. **An owner can miss an unknown run outcome.** ADR-0093 leaves a run open when the execution
   service is unreachable or has no history of its workflow. ADR-0097 lets an owner close such
   a run once its cancellation is committed. The observation and the controls live only on the
   run page. The task stays `running`, so it never reaches the failed-task queue, and nothing
   tells the founder a decision is waiting. When the outcome first became unknown was not
   recorded either: `first_checked_at` is the first check of any kind, often a healthy one.
2. **A suspension hands over work silently.** ADR-0098 routes a failed or blocked task to
   owners and admins once its responsible person is suspended. It notes the gap: a suspension
   plans no push. If the original failure or blocking push was already processed (sent to the
   responsible person, skipped for everyone else), the owner or admin taking over hears nothing.

## Decision

### 1. `run_outcome_unknown` queue items (owners)

- **Source.** A live run (`queued`/`running`) whose `run_outcome_checks` row is `unknown` with
  `NOT_FOUND` or `UNREACHABLE` (`apps/api/src/operations/unknown-outcomes.ts`). A check is one
  row per run, so the item is keyed by the run (`record {type: agent_run}`). Rechecks update the
  item; they never add one.
- **Removal.** Derived on every read, nothing stored. The item goes away when:
  - the check turns `watching` (a healthy observation), `recovered` or `abandoned` (an owner's
    closure);
  - or the run stops being live (the worker finishing, the reconciler, a cancellation).
- **Who.** Owners only (`actor {role: owner}`): the closure command requires an owner
  (ADR-0097). Admins, auditors, members and other tenants never get it (RLS plus the role
  check).
- **What it shows.** `link {resource: run, anchor: outcome}` opens
  `/t/<tenant>/run/<id>#outcome-unknown-h`. That is the unknown-outcome notice, with the
  cancel control and, once fenced, the closure form. `runId` is the run. The optional
  `outcome` holds:
  - `workflowStatus` and `unknownSince`;
  - `lastCheckedAt`, `checks` and `checkRevision` (the revision a closure would confirm);
  - `fenced` and `cancelRequestedAt`.

  `detail` says what to do next: cancel the run first, or review it and close it.
  `waitingSince` is `unknownSince`, or for older rows the last check. The home page's Needs
  attention list shows one muted line: unknown since, last checked (n checks), and whether the
  cancellation is committed.

- **Reading closes nothing.** Listing the item makes no cancellation, closure or check. The
  closure endpoint is unchanged. It still requires the fence, an owner, the run, and the
  confirmed check revision. A closure page left open across a newer check is refused with 412.
- **Not pushed.** The kind has no push opt-in. The push sender's text table lists it only so
  the table stays complete.

### 2. `unknown_since` (migration 0091)

`run_outcome_checks.unknown_since` belongs to the database. A `BEFORE INSERT OR UPDATE`
trigger handles it:

- It sets the value to the observation's `last_checked_at` (or `now()`) when a check enters
  `unknown`, on insert or from another state.
- It keeps the value through `unknown` rechecks and into `abandoned`.
- It clears the value for every other state.
- It replaces whatever a writer supplies.

The column is outside the observation revision (ADR-0097), so a closure confirmation is
unaffected. Existing unknown rows keep `NULL`: when they became unknown was never recorded, so
no value is guessed. The UI then shows "Unknown" without a start time.

### 3. Takeover push on suspension

- **Planning.** The relay plans `MemberSuspended` (`apps/worker/src/push-plan.ts`,
  `takeoverCandidates`). This happens only while the suspension in the payload is still the
  person's open one (no reinstatement), the membership is `suspended`, and their role holds
  `task.review`. With a role that lacks it, the item already belonged to owners and admins, so
  nothing changed hands.
- **What is planned.** For every failed task the person is responsible for, and every blocked
  task they are responsible for, the relay plans one delivery per opted-in subscription in the
  tenant. "Responsible" uses ADR-0098's rule, repeated in SQL in the worker: the latest run's
  initiator or the creator, and the human blocker or, for a nonhuman blocker, the creator. Each
  delivery has the task's own kind (`failed_run` / `blocked_task`) and the episode
  `takeover:<suspension id>:task:<task id>:<transition into the current state>`. The existing
  `(subscription_id, episode)` uniqueness makes a replayed event plan nothing. A later
  suspension of the same person is a new takeover.
- **Sending** (`PushSender`). The rules are the same as for every delivery: the subscriber is an
  active member, and the item is in their own queue (fallback routing: owners and admins,
  never ordinary teammates). In addition:
  - the task episode named in the takeover must still be current (`taskStateEpisode`), so
    retried, unblocked or cancelled tasks are stale;
  - the item's `routedFrom` must be the suspended person with reason `suspended`, and their
    open suspension must be the one named. A reinstatement first makes the item theirs again,
    and the takeover is skipped;
  - the subscription must not already have received the same task episode's original push.
    Otherwise it is skipped: `already alerted for this episode`.
- **One alert per owner or admin.** An original failure or blocking delivery whose responsible
  person is suspended is not sent once a takeover delivery exists for the same subscription,
  suspension and task episode (`superseded by the takeover alert`). The takeover alert stands
  for it. Whichever of the two the sender reaches first, the subscriber gets one alert.
- **Lock-screen text.** "Open work from a suspended teammate is now yours in `<company>`." It
  carries the same tag (`<kind>:<task>`) as the original, so a browser that already shows that
  task's notification replaces it.
- **History.** The task's history still names the original initiator, creator or blocker. Only
  routing changes, as in ADR-0098.
- **Reinstatement.** Ordinary routing returns at once (ADR-0101). A takeover still pending is
  then skipped as not actionable by the subscriber.

## Consequences

- An unknown outcome becomes visible to every owner, in the queue they already read, until it
  resolves or someone closes it. It costs one indexed join per owner's queue read.
- The responsible-person rule exists twice: `apps/api/src/operations/stranded-work.ts` for the
  queue and `push-plan.ts` for planning. The worker cannot import the API. The sender's send-time
  check uses the queue's copy, so a divergence could only plan a delivery that is then skipped,
  never send one the queue would not show.
- Two senders could process an original and its takeover in parallel processes. The original
  could then check for the takeover before it was planned while the takeover checks the original
  before it is marked sent. The window lasts as long as one HTTP request, and the result would be
  two alerts for one handover. It is accepted, as for other push races (ADR-0058).

## Tests

- `tests/integration/run-outcome-queue.api.test.ts` (real PostgreSQL, Keycloak, Temporal, real
  worker):
  - a dispatched run goes unreachable, then unknown (one owner item with every field; admins,
    an auditor and another tenant's owner see nothing; reading changes neither the run nor the
    check);
  - a recheck still gives one item with the same `unknownSince` and the newer check and
    revision;
  - then reachable: the workflow is running and the item is gone;
  - a new unknown episode starts its own `unknownSince`;
  - a fenced run says so, and a stale closure after a newer check gets 412 while the item stays;
    closing at the current revision removes it;
  - a late worker finish raced with an owner closure removes it either way;
  - recovery removes it;
  - a directly written `unknown_since` is ignored.
- `tests/integration/suspension-takeover-push.api.test.ts` (relay and sender):
  - the original was sent before the suspension: each owner and admin gets one takeover alert,
    the suspended person is skipped, the ordinary teammate is skipped, the other tenant's
    subscription gets no delivery, and history is unchanged;
  - a replayed suspension event plans and sends nothing;
  - a blocked task is handed over the same way;
  - the original is still pending: it is superseded, and the takeover is the one alert;
  - reinstated before sending, unblocked before sending, retried and failed differently: each
    stale takeover is skipped, and the new failure gets its own single push;
  - a second suspension is a new takeover;
  - an auditor's suspension plans nothing.
- `apps/api/src/notifications/takeover.test.ts`: episode parsing, kinds, lock-screen text (no
  title or detail), and the run link path.
