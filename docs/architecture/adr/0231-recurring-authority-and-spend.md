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
