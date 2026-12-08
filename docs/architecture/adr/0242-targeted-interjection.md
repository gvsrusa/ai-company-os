# ADR-0242: Personal draft queue and targeted interjection

- **Status:** Accepted (14d: personal queue, queued sends through the 14c path, interjection to
  one named turn with an authenticated backend acknowledgement; adoption of the interjection
  protocol by the hosted and private runtimes remains with the runtime integration owner)
- **Date:** 2026-12-08
- **Owner:** database (0236), api (`sessions/draft_queue`), contracts (`session-draft-queue.ts`),
  web (session page › Queued drafts)
- **Builds on:** ADR-0228 (session records, participants), ADR-0237 (governed turns,
  `SessionTurnIdentity`, `clientSendId`, effect digest, admission), ADR-0230 (run-authenticated
  routes with the signed run envelope)
- **Source:** docs/design/cowork/BATCH6.md §14d, DECISIONS.md Batch 6 reservations (0236 / 0242)

## Context

While a turn runs, people keep thinking. They want to line up what they will say next, edit,
reorder or drop it, and, where the running work can take it, add a note to that one turn without
it landing somewhere else. Two risks dominate: a send that races the end of its turn and silently
lands on the next one, and a retried or double-clicked send that runs twice.

## Decision

1. **The queue is personal.** Drafts belong to one person and one session
   (`cowork_session_queued_drafts`); RLS shows a person only their own, and only while they hold a
   role on a visible session. Another participant never reads them. A per-person queue revision
   (`cowork_session_draft_queues`) moves on every change, so reordering in two tabs conflicts (412)
   instead of overwriting. Each draft has its own revision (If-Match for edit and remove).
2. **Stable send identity and a payload digest.** A draft keeps the `clientSendId` it was created
   with; the same ID with the same payload is a replay, with another payload a 422. The payload
   digest binds body, delivery mode, target identity, command and pins.
3. **Claim and receipt in one transaction.** Submitting locks the draft and commits its receipt
   with the claim: an ordinary message (session revision precondition), or a 14c turn through the
   same review, confirmation and admission, using the draft's `clientSendId` as the turn's send ID
   (the 14c confirmation code was split into a shared `commit` so both paths are one). A draft
   already claimed returns its receipt and retries a lost run hand-off: one draft, one admission,
   one turn.
4. **Interjection names one turn, exactly.** An interjection carries the `SessionTurnIdentity`
   (session, turn, run, tool revision) the person saw; another run or tool revision is 412, an
   ended turn 409. It is offered only for a turn whose backend declared the protocol; every other
   turn offers ordinary queueing (409 `session_interjection_unsupported`).
5. **The backend is authenticated by the run, and its facts are its own.** The turn's run fetches
   (`GET /v1/agent-runs/{run}/interjections`) and acknowledges or refuses
   (`POST …/{id}/acknowledgement`) with its signed envelope. The first fetch declares
   `interjection.v1` for that turn. Fetch, delivery marks and acknowledgements run only in definer
   functions scoped to the run's own turn; a trigger refuses any other writer of those facts. The
   acknowledgement is bound to the payload digest and returns a stable acknowledgement ID.
6. **A race with completion never moves a send.** When the turn ends before its backend fetched an
   interjection, it returns to the queue with a failure note for explicit retargeting. When the
   backend fetched it but the turn ended without acknowledging, it is fenced as `outcome_unknown`:
   not editable, not removable, settled only by a late acknowledgement or refusal from that
   backend. Nothing is ever retargeted automatically.
7. **Clearing removes unsent drafts only.** Sent receipts stay until removed one by one; in-flight
   and uncertain interjections cannot be removed.

## Consequences

- Neither the hosted Rust runtime nor the TypeScript worker fetches interjections yet, so no turn
  declares the protocol today and the session page offers ordinary queueing for every turn. When a
  runtime adopts the two run-authenticated calls (fetch before each model step, acknowledge after
  the note is in the model's context), interjection appears for its turns without a schema change.
- Drafts are ordinary conversation bodies: they go with their session (0208/0214 purge, 30 days
  after last use) and are hidden at once when the person loses their role on the session.
- The 14c confirmation is now `compose::commit` plus a hand-off; its behaviour is unchanged.

## Batch 7 addendum: hosted runtime wiring

- The hosted agent workflow adopts the protocol behind the patch marker `hosted-session-turn-v1`.
  A run first asks `GET /v1/agent-runs/{run}/session-turn` whether it belongs to a session turn;
  only those runs fetch interjections. Histories without the marker replay unchanged.
- At each model-step boundary the workflow fetches `/interjections` with the signed envelope (the
  first fetch declares `interjection.v1`), appends each new note once to the durable message list
  as a user message (pinned, so windowing keeps it), and after the step acknowledges its digest as
  `delivered`. If the step cannot run (`ModelJobTooLarge`) it records `rejected` with a reason.
- A fetch failure skips that boundary; a lost acknowledgement is retried at the next boundary and
  otherwise left to the API's `outcome_unknown` fence. A note never moves to another turn.
- Private (pool) runtimes keep ordinary queueing; they do not fetch.
