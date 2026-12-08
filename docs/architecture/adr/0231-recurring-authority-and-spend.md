# ADR-0231: Recurring authority and spend

- **Status:** Accepted (19a: one-shot routines with fresh context; addendum: recurrence (19b);
  addendum 2: presets, routines from history and Run now (19c))
- **Date:** 2026-12-08
- **Owner:** database (0216), api (`routines/oneshot`), contracts (`oneshot-routines.ts`), web
  (company › More sections › Routines)
- **Builds on:** ADR-0221 (admission and unattended spend), task start (`start_plan_task`),
  ADR-0213 (Panes)
- **Source:** docs/design/cowork/BATCH4.md §19a, DECISIONS.md Batch 4 reservations (0216 / 0231)

## Context

People want work to start later without being present: "write the digest at 07:30 Berlin time".
Work that starts unattended must not inherit open-ended authority or spend. A routine therefore
has to be approved once with its exact terms (time, employee, route, maximum spend). It fires at
most once. Every way it can fail to fire (late, expired, cancelled, sponsor gone, fleet stopped,
budget exhausted) must be visible. The authority ("may it still fire") is a different fact from
the disposition ("what happened when it was due"), and the two must not be blended.

## Decision

1. **One approved occurrence.** `routines` (kind `one_shot`, revision 1) holds immutable terms:
   project, employee, title, instruction, local wall time and IANA zone, the resolved UTC offset
   and fold, due and expiry instants, a spend limit of 0 to $1.00, a missed-trigger rule (`skip`
   or `catch_up_once`), the sponsor and role, and the exact approved preview with its SHA-256
   basis. One `routine_occurrences` row per `(routine, revision, due_at)` carries the
   disposition, linking the real task and run it created. `routine_occurrence_events` is
   append-only. A trigger makes the terms immutable and terminal states final. Deletes are
   refused.
2. **Preview, then approve exactly that.** The preview resolves the wall time in Postgres's zone
   database: a gap is refused (`routine_time_nonexistent`), and a fold must be chosen
   (`routine_time_ambiguous`). It shows local and UTC time, employee and route, reasoning
   support, fresh context, blockers and the maximum spend. Approval re-runs the preview, and a
   different digest is refused as `routine_preview_stale`. The due time is 1 minute to 366 days
   ahead. The window ends after the due time and at most 7 days after it.
3. **Spend is bounded by the approval.** The maximum is the lowest of the requested limit, the
   company's unattended per-occurrence authorization (it must not end before the due time) and
   the execution policy's cost cap. A missing authorization gives a $0 maximum rather than a
   refusal. Paid spend needs an owner, both in the API (`routine_owner_required`) and in a CHECK.
   At admission, the routine's approved bound caps the per-occurrence term, so a $0 routine is
   admitted as unauthorized ($0) and is never held for money.
4. **Firing is a leased, service-principal decision.** `auth.claim_routine_occurrences` (SECURITY
   DEFINER) leases due occurrences with `FOR UPDATE SKIP LOCKED`, so two schedulers never take
   the same one. An expired lease is retaken, and the attempt count is recorded. Under the
   service principal, each occurrence then gets exactly one of these decisions:
   - **expired** after its window.
   - **skipped** when noticed more than 10 minutes late under `skip`.
   - **denied** when the sponsor is no longer an active owner, admin or member, when paid spend
     no longer has an owner sponsor, or when the start is refused (with the problem's code).
   - **deferred** while the fleet is stopped, without a decision.
   - **fired** otherwise: a `routine` task and its run are created and admitted like any
     unattended run. A late `catch_up_once` is marked late.
5. **Human cancel only before firing.** The sponsor, or an owner or admin, may cancel an enabled
   routine whose occurrence is still scheduled (`If-Match`). RLS separates human and service
   updates. Every UPDATE policy repeats its role condition in WITH CHECK, so no person can decide
   an occurrence.
6. **Authority and disposition stay apart.** The API returns `authority` (enabled, consumed,
   ended, cancelled) next to `disposition`. The disposition is scheduled, queued, held, running,
   settled, reconciliation required, skipped, denied, expired or cancelled, derived from the
   occurrence, run, admission request and spend reservation. The record links the real task,
   run and admission record.

## Consequences

- The scheduler is the `aicos-api fire-routines` job, also registered as the API's `Routines`
  background job (every `ROUTINES_POLL_MS`, default 15 s; drains while a full batch of 20 was
  leased). It runs with the other recovery jobs, or alone with `ROUTINES_SCHEDULER=true` when
  `AICOS_BACKGROUND_JOBS=false`; `ROUTINES_SCHEDULER=false` turns it off. Every API instance may
  run it: the occurrence lease admits one decider.
- Only fresh context exists. Continuing a conversation or pinning private files waits for slice 09.
- Recurrence (19b) extends this table with new revisions and kinds. The occurrence identity
  `(routine, revision, due_at)` already admits it.

## Addendum (Cowork 19b, migration 0225): recurrence and missed-trigger reconciliation

- **Status:** Accepted (2026-12-08). Owner: database (0225), api (`routines/recurrence`),
  contracts (`routine-recurrence.ts`), web (company › Routines, recurring section).
- **Source:** docs/design/cowork/BATCH5.md §19b.

### Decision

1. **One table, two kinds.** One-shot rows keep every 0216 term, occurrence id and history; a
   CHECK keeps them complete and the guard keeps them final as before. A `recurring` row holds
   only identity (company, project, employee, title) and authority: `draft` (an agent's
   proposal) → `enabled` ⇄ `paused` → `ended` | `cancelled`. `routines.revision` names the
   immutable `routine_revisions` row in force; it moves forward one at a time.
2. **Immutable revisions.** A revision holds the instruction, schedule (five-field cron in an
   IANA zone, or a fixed elapsed interval of 15 min–92 days from an approved anchor instant), the
   reviewed fold, the end of authority (≤ 366 days), the missed-trigger rule (default `skip`),
   context (`fresh`, or `continuing` a conversation at its latest or a pinned revision), and the
   per-occurrence ($1 max) and cumulative ($100 max) caps (default $0; positive caps need an owner,
   in the API and a CHECK). Approval (sponsor, role, preview basis and exact preview) is written
   with a person's revision, or once when a person activates an agent's draft.
3. **Preview, then approve exactly that.** The preview shows the next five instants in local time
   and UTC, the number of occurrences before the end, cron wall times the zone skips (no instant)
   and repeated ones (the reviewed fold, used once), context, caps against the company's
   authorization, and blockers. Approval, revision and draft activation re-run it; a different
   digest is `routine_preview_stale`. Occurrences must be at least 15 minutes apart.
4. **A locked cursor; one waiting occurrence.** `routine_schedules.cursor_at` only moves forward;
   every instant at or before it is accounted for. A partial unique index admits one scheduled
   occurrence per routine, and `(routine, revision, due_at)` stays unique, so an approved schedule
   creates at most one task per instant. The `fire-routines` pass (unchanged claim) hands a
   recurring occurrence to `recurrence::decide`, which in one transaction decides it, records every
   already-missed later instant as one `skipped_interval` (count and range), advances the cursor
   and materializes the next occurrence — or ends the schedule when none is left.
5. **Missed triggers.** Under `skip` a late occurrence and its whole recovery window start
   nothing (a week offline starts none). Under `catch_up_once` the first late occurrence fires as
   the window's single catch-up (`late`) and the rest are skipped. Resuming a pause previews the
   instants passed meanwhile; they are skipped, unless the approved rule allows a catch-up and the
   person chooses it, in which case only the latest one is materialized.
6. **Current authority at lease and admission.** Before firing: fleet stop (defer), superseded
   revision, pause, end of authority (`expired`, ends the schedule), sponsor still an active
   owner/admin/member (an owner for paid caps), the sponsor still able to read the continued
   conversation (`auth.routine_session_revision`, a definer function because sessions are private;
   else `context_access_revoked`), and the cumulative cap (`cumulative_cap_exhausted`, ends the
   schedule). At admission `routine_spend_bound(run)` caps the per-occurrence term with the lowest
   of the revision's cap and the cumulative remainder (other occurrences' admitted, outstanding and
   settled spend); the company's $1 per occurrence and $10 per rolling 24 h still apply.
7. **Agent proposals.** `POST /v1/agent-runs/{run}/routine-proposals` (signed run envelope, run
   still queued or running) records a `draft` for the run's own project and employee with a fresh
   context. It has no authority and no occurrence until a person approves it in their own name.

### Consequences

- A revision cancels the waiting occurrence of the old revision as `superseded`; a cancel cancels
  it as `cancelled`. Pausing leaves it waiting; if it falls due while paused the scheduler skips it.
- Continuing context records the conversation and revision each occurrence was authorized to use
  (`routine_occurrences.context_session_*`). The worker does not yet load conversation messages
  into the run's prompt; that consumer belongs to the session/turn interface (14c) and the
  recorded revision is its boundary. Private file context still waits for qualified 09 delivery.
- Revisions name the conversation by id without a foreign key, so session purge is not blocked.
- 19c (presets and Run now) consumes the revision and the occurrence ledger.

## Addendum 2 (Cowork 19c): presets, routines from history, Run now and the ledger

- **Date:** 2026-12-08
- **Owner:** database (0242), api (`routines/presets`), contracts (`routine-presets.ts`), web
  (conversation › Routines)
- **Builds on:** this ADR's 19b addendum, ADR-0223 (06c's selection and redaction contract),
  session history (14b)
- **Source:** docs/design/cowork/BATCH6.md §19c, DECISIONS.md Batch 6 reservations (0242 / extend 0231)

### Context

A person wants several routines on one conversation, a quick way to write common schedules, a way
to turn what was said in the conversation into a routine's instruction, and a way to run one
approved routine once now — without the manual run changing the schedule or escaping the caps
the scheduler enforces.

### Decision

1. **Presets are product content that yields a cron expression.** Catalog revision 1 offers
   `hourly` (minute), `daily` and `weekdays` (time), `weekly` (weekday, time) and `custom`
   (expression). The expression is what 19b previews, approves and stores; a different catalog
   revision is refused. "Manual only" is not offered: 19b's schedule requires at least one instant
   before the end of authority, and every recurring routine can be run now.
2. **Routines of a conversation.** `POST S/routine-drafts/preview` turns a preset and,
   optionally, selected messages with redactions (resolved under the caller's own access, as 06c)
   into 19b terms for the conversation's project; continuing context reads that conversation. The
   preview is 19b's plus the conversation, preset and message references (with excerpts), and its
   basis covers all of it. `POST S/routine-drafts` re-runs it as the approver and requires that
   basis (`routine_preview_stale`). With no instruction, the redacted passages seed it. Revision,
   pause, resume and cancel stay 19b's routes.
3. **Provenance is written once.** `routines` records the conversation id (no foreign key, as
   continuing context), source kind, preset id, revision and parameters, and for history the
   ordered message references (id, sequence, content digest, redactions — never text) with the
   digest of the reviewed source. A guard refuses any change. A restrictive insert policy admits a
   conversation id only when `auth.routine_session_revision` says the creator can read it in the
   routine's project. A conversation may hold many routines, each independently revisioned.
4. **Run now is one manual occurrence decided like a scheduled one.** The requester (sponsor,
   owner or admin; `routine_run_now_forbidden` otherwise; an owner for paid terms) names the terms
   revision they saw (`routine_terms_changed` if it moved) and an Idempotency-Key. The tenant's
   service principal then, under the routine row lock the scheduler takes, rechecks the requester
   and applies the scheduler's checks in order — fleet stop (refused, nothing recorded), sponsor
   still active and an owner for paid caps, continuing conversation still readable by the sponsor,
   cumulative cap left — and either starts the task and run through the scheduler's start path
   (`fired`) or records `denied` with why. The occurrence is inserted already decided with
   `origin = 'manual'`, the requester, the key and the request digest; it is never `scheduled`,
   so the one waiting occurrence, the lease and the cursor are untouched and the next trigger does
   not move. `(routine, request_key)` is unique: the same key and body replays the occurrence
   (200), another body is `idempotency_key_reuse`. Admission applies `routine_spend_bound` to the
   manual run like any other, so manual and scheduled work share one cap ledger and the company's
   $1 per occurrence and $10 per rolling 24 h still apply.
5. **Origins.** Each ledger entry is `scheduled`, `catch_up` (a scheduled occurrence fired late as
   its window's one catch-up) or `manual`. 0216's `(routine, revision, due_at)` uniqueness is
   unchanged: a manual occurrence is due at the clock time of its request, and its request key
   is unique per routine as well.
   `GET /v1/recurring-routines/{id}/occurrences` pages the ledger (newest first, cursor = an
   occurrence of that routine, else `invalid_cursor`); `GET S/routines` lists the conversation's
   routines with provenance, remaining cumulative bound and what the viewer may do.

### Consequences

- A lost Run now response is recovered by retrying with the same key; an undelivered dispatch
  after commit is recovered by the dispatch job, as for scheduled runs.
- Two concurrent Run now requests, or one racing a scheduled tick, serialize on the routine row;
  each fires only after the same checks, and admission bounds paid spend by what the cumulative cap
  has left, so the cap is not exceeded.
- The worker still records the continuing-context boundary without loading those messages (19b);
  history-derived routines carry the reviewed excerpt only in the instruction the person approved.
