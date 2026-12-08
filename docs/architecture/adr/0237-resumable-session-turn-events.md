# ADR-0237: Resumable session turn events

- **Status:** Accepted (14c: governed `/run` turns, durable ordered projection of actual run
  events, resumable sealed cursor; skills as slash commands, queued interjection, command
  decisions, cross-chat disclosure and media remain assigned to 06c and 14d–g)
- **Date:** 2026-12-08
- **Owner:** database (0222), api (`sessions/turns`), contracts (`session-turns.ts`), web (session
  composer › Run a task, turn cards)
- **Builds on:** ADR-0228 (session records, history, participants), the run start and dispatch
  path (readiness assessment, `run_dispatches`, dispatch reconciler), ADR-0221 (admission),
  migration 0200/09b (granted folder roots and their listings)
- **Source:** docs/design/cowork/BATCH5.md §14c, DECISIONS.md Batch 5 reservations (0222 / 0237)

## Context

Slice 14 made a session a record of messages that never runs anything; 14b shared it with explicit
participants. People now want to start work from the conversation and watch it: text as the model
produces it, tool calls as they are requested, decided and finished, the plan revision the work
followed, and a final answer, and they want to come back after a disconnect without seeing the
same text or card twice. The work must stay governed exactly as a run started from a task is:
the same readiness assessment, execution policy, maximum charge, admission and dispatch fence.

## Decision

1. **Appending stays inert; a turn is the executable path.** `POST …/messages` is unchanged. A
   turn (`POST /v1/cowork-sessions/{id}/turns`) needs `run.start` and a role on the session (owner,
   manager or participant). The only command offered is `/run`: one run of a ready task of the
   session's project by one active AI employee of its company, optionally linked to one plan
   draft of the project. Skills are not offered as commands: no skill has a session execution path
   yet (06c).
2. **Review binds the effect.** `POST …/turns/preview` evaluates the command with the readiness
   assessment a direct start uses (plus company admission) and returns its scope, description,
   maximum charge (the policy cost budget), effective tools and their revision, model routes, the
   pinned plan revision, each pin's state and `effectDigest`, a SHA-256 over all of these and the
   agent and policy versions. Creating requires that digest; any change is
   `412 session_turn_preview_stale`. Nothing is written by a preview.
3. **One transaction, one dispatch per authorized send.** Creating locks the session, checks the
   message revision, re-evaluates the effect, starts the run through the existing start path
   (agent run row, `RUN_QUEUED`, `run_dispatches` intent, transition, audit), appends the message
   (with references to the task, the run and the plan draft), records the turn and projects its
   first events, all in one commit. The run is handed to the execution service after the commit;
   a lost hand-off is delivered by the dispatch reconciler, and a replay retries the hand-off
   (skipped once started). `(session, actor, clientSendId)` is unique: an exact replay (same
   actor, body, command, pins and reviewed digest, `request_digest`) returns the same turn;
   anything else is `422 idempotency_key_reuse`. One send therefore yields one run, one admission
   reservation and one charge.
4. **The projection is driven by actual events and is durable.** `cowork_session_turn_events` is
   written only by owner-run functions: an `AFTER INSERT` trigger on `run_events` (worker and API
   writes) and `cowork_session_turn_sync`, a catch-up called after recording a turn and on every
   read (it recovers anything missed, e.g. the queued event written before the turn existed, or a
   restart). Each source event is projected at most once per turn (`source_event_id`, the run
   event's id). Mapping: run queued/started/budget → `state`; model requested/failed/fallback →
   `model`; a model completion's recorded content preview → `text` (≤500 characters per step, as
   the run log records it; the full answer is the run's output); tool requested/allowed/rejected/
   succeeded/failed → `tool` keyed by its request; run completed/failed/cancelled → `terminal`;
   anything else → `activity` (type only). The pinned plan revision is a `plan` event. The turn row
   carries the projected state and last sequence.
5. **Three counters stay separate.** The message `revision` (append precondition), the shared
   `metadataRevision` (14b) and the turn-event `sequence` (stream position) are never mixed.
6. **Resumable, reauthorized stream.** `GET …/turns/{turn}/events?cursor=` returns events after a
   sealed cursor `{after, at}` bound to the caller, session and turn (another binding is 400). A
   cursor older than 15 minutes answers `cursorExpired`; the client reloads the durable projection
   from `GET …/turns/{turn}`. Every read re-checks the session (RLS: removed participants,
   suspended members and deletion markers get 404/403) and the turn's task and run in the
   session's project; when they are no longer visible the result is `unavailable` and no event is
   delivered. Results: `live`, `terminal`, `interrupted` (the run ended without a terminal event
   reaching the turn), `unavailable`, `cursorExpired`. Clients merge pages by sequence, so a
   replayed or overlapping page never repeats text or cards.
7. **Pins are qualified per installation.** An `@` pin names one file entry of the latest listing
   of a root granted to the project, with the root and its installation active. A pin that is no
   longer qualified refuses creation (`409 session_turn_pin_unavailable`) and reads as
   `unavailable` afterwards. Pins are recorded with the turn; their bytes are not delivered to the
   run (no session byte path is qualified).
8. **Frozen interface for 07d.** `SessionTurnIdentity {sessionId, turnId, runId, toolRevision}`
   (Rust `TurnIdentity`, `identity_of_run`), `toolRevision` = SHA-256 of the sorted, distinct
   effective tool names, and the stream cursor scope `cowork-turn-events:{tenant}:{user}:{session}:{turn}`.
9. **Retention.** Turns cascade from their session and message, events from their turn, so the
   0214 purge, its deletion markers and their reapplication to a restored copy cover turn bodies
   and projections. Runs, run events and spend are separate records and are never purged here.

## Consequences

- A person sees exactly what a governed run did, in order, from the session, and a lost reply,
  double click or reconnect can neither start a second run nor duplicate the stream.
- The trigger adds one indexed lookup per run event; runs started outside a session are unaffected.
- The model's text streams per step (the worker records step completions, not tokens); a
  token-level stream would need a worker change and a new event type.
- The session message body is recorded and shown with the turn; the run works from its task (the
  run start accepts no free-form instructions). Interjection into a live run is 14d.
