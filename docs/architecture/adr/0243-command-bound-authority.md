# ADR-0243: Command-bound authority for session turns

- **Status:** Accepted (14e: structured questions, invocation decisions and named command stops
  of one session turn; live qualification of external command stop against a certified 12/12b
  backend, or a 12c gateway, remains outstanding)
- **Date:** 2026-12-08
- **Owner:** database (0237), api (`sessions/command_decisions`), contracts
  (`session-command-decisions.ts`), web (session page › turn decision cards)
- **Builds on:** ADR-0237 (session turns and their ordered event projection), ADR-0207 (run
  envelope as bearer, `run_effect_fence()`), ADR-0228 (session roles), ADR-0224 addendum (07d
  effective tools and their revision)
- **Source:** docs/design/cowork/BATCH6.md §14e, DECISIONS.md Batch 6 reservations (0237 / 0243)

## Context

A turn's run sometimes needs a person: a question with a bounded answer, a decision on one tool
invocation, or a stop of one long command while the rest of the turn continues. These must
survive a reload, resolve exactly once, and never let a stale or forged answer authorize an
effect. A control request is not evidence: a stop is only real once the backend proves it.

## Decision

1. **Only the authenticated run creates requests.** Questions, invocation requests, command
   registrations, command receipts and invocation uses are accepted only on
   `/v1/agent-runs/{runId}/session-…` with the run's signed envelope (the same key and token API
   dispatch hands the worker). The API then acts as the tenant's service principal and is scoped
   to that run's own turn through `auth.cowork_turn_of_run()`. Run-side INSERT policies require the
   service principal and that the row's turn, session, company and project are the run's. A
   person's request context can never write these rows.
2. **People decide with explicit authority.** Answer, decline, allow, deny and stop require
   `approval.decide` (auditors excluded) and decision authority on the turn: the person who started
   it, or the session's owner or a manager (`auth.cowork_turn_decider`). Other participants see
   the cards and cannot decide (`session_decision_authority_required`).
3. **Requests are immutable; each resolves once.** A request carries a `request_digest` over its
   canonical body; the response references it through a composite foreign key and the request's
   primary key admits one response. A changed argument, tool revision, policy or target is a new
   request. Concurrent answer/decline or allow/deny leave one response; the loser gets
   `session_decision_resolved`. Expiry (30 s – 24 h) and an ended turn close a request
   (`session_decision_expired`, shown as `expired` / `closed`). Client decision IDs replay the
   original result and refuse reuse with another body.
4. **An allow applies once, rechecked at effect time.** An invocation request binds the tool, the
   redacted arguments shown, the canonical argument digest, the turn's effective-tool revision,
   destination, scope, both consequences and an authority revision (the tool's grant state on the
   run, the employee and the company policy, and the employee's status). A decision cannot grant
   an ungranted tool. Before the effect the run calls `…/use` with the actual argument digest and
   tool revision; the API recomputes authority, checks the turn's reviewed maximum charge and
   `BUDGET_EXHAUSTED`, and passes `run_effect_fence()`. The use row's primary key makes a second
   use impossible.
5. **Stops are bound to a command generation and proven by the backend.** A command is
   registered with an instance id and generation (a reused process id is a new generation) and
   the stop capability the backend actually has. A stop is accepted only where that capability
   was advertised and the command has not ended, for the exact generation shown. Stop status is
   derived from receipts only: `requested` → `acknowledged` → `terminated` /
   `already_terminal`, or `unknown`; `unsupported` where none was advertised. At most one ending
   (terminated, already terminal or exited) is recorded per command.
6. **Committed transitions use the existing stream.** Each row is projected once into the turn's
   ordered events (0222) as an `activity` event with its own type (`QUESTION_REQUESTED`,
   `INVOCATION_ALLOWED`, `COMMAND_TERMINATED`, …). The turn-event `source_event_id` check gains a
   `decision:` prefix; no event-union change was needed. The event's sequence anchors the card.
7. **Retention follows the turn.** Every table cascades from its turn, so the 0214 purge and
   deletion markers apply unchanged.

## Consequences

- No current hosted backend advertises a controllable external command, so the UI offers no stop
  until a certified backend registers one with `stopSupported: true`. External command stop is
  qualified per backend, separately from this schema.
- The hosted workflow does not yet pause a tool call for a person; wiring a run to ask and to
  consume an allow is integrator-owned (worker dispatch and the effect fence) and uses the routes
  above unchanged.
- Existing task review questions and platform approvals are untouched.

## Batch 7 addendum: hosted runtime wiring

- Behind the patch marker `hosted-session-turn-v1`, a session turn's hosted run offers an
  `ask_person` tool (prompt, options, multiple). Asking creates a question through the signed run
  API, waits durably (backoff timers up to 15 s, expiry at most one hour and never past the run
  deadline) and returns the answer, a decline or the expiry as the tool result. A worker restart
  resumes the same wait; request client IDs derive from the run and the call sequence, so a replay
  never creates a second request.
- A session turn's high-risk tool call (risk `high`, REST GETs excluded) first records an
  invocation request carrying the redacted arguments, their digest and the turn's tool revision,
  and waits for a person. Denied, expired or closed requests end the call as refused.
- An allow is consumed with `POST .../session-decisions/{request}/use` immediately before the
  effect, after the worker's own authority and run-effect fence checks, outside its transaction.
  The API rechecks arguments, tool revision, authority, budget and the fence. An ambiguous use
  (transport failure or already used) is held: the call is refused and never repeated.
- The allow is additional: the existing platform approval for the effect is still raised.
- The turn's tool revision comes from a new run-authenticated read,
  `GET /v1/agent-runs/{run}/session-turn` (404 when the run is not a session turn's).
