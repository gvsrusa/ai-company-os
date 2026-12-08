# ADR-0231: Recurring authority and spend

- **Status:** Accepted (19a: one-shot routines with fresh context; recurrence (19b), presets and
  Run now (19c), continuing or pinned context not yet offered)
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
