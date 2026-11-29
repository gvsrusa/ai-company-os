# ADR-0086: Durable planning dispatch, and consumer migrations to close in My Work

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, database, contracts, web
- **Requirements:** ORG-003 (planning), RUN-003 (budgets), CAP-015, LIF-008, WORK-001 (work
  queue), NFR-002 (tenant isolation)
- **Amends:** ADR-0059 (plan drafts), ADR-0062 (stranded drafts), ADR-0051 (work queue)
- **Builds on:** ADR-0065 (durable run dispatch), ADR-0077 (proof of consumer migration),
  ADR-0081 (spend-ledger route)
- **Decision maker:** founder (pre-approved implementation, 2026-11-28)

## Context

**Planning.** Task runs have had durable dispatch recovery since ADR-0065. Planning still
committed a draft, then in a separate step marked it generating and started its workflow, and
failed the draft on any start error. A crash before the hand-off left a `draft` that the
stranded-draft reconciler (which scans `generating`) never saw. A response lost after Temporal
accepted the start told the founder to draft a second plan, which could pay for the same
planning twice.

**Migrations.** Accepting a migration task does not retire the consumer's dependency
(ADR-0077). The consumer still completes the migration with the right environment, a replacement
pin and passing test evidence. The work queue showed the task review, and nothing once that was
accepted, so the action that blocks interface retirement dropped out of sight.

## Decision

### 1. The dispatch intent commits with the draft (migration 0073)

- `plan_dispatches`: one row per draft, inserted in the draft-creation transaction as `pending`.
  It binds the draft's `planning_run_id`, its workflow id `plan-draft-<run id>` and its persisted
  `execution_route` through a composite foreign key onto `plan_drafts`, so it cannot point at
  another run or route. Scope is immutable, `started` and `refused` are final, and rows are never
  deleted (guard triggers). ENABLE+FORCE RLS: current tenant and active member; inserted only by
  the creator, updated only while pending.
- `due_at` (creation + 30 s) is the after-commit dispatch's grace period. `expires_at`
  (creation + 15 min) bounds the retry window: after it nobody starts the workflow.
- Drafts left in `draft` from before 0073 get an already-expired record, so recovery fails them
  with a reason instead of starting stale work.

### 2. One dispatch path for the API and the reconciler

`PlanningService.dispatch(ctx, draftId, 'now' | 'recover')` runs after the create (and again on
an idempotent replay of it), and from `PlanDispatchReconciler`. The reconciler leases records
past `due_at` through `auth.claim_pending_plan_dispatches` (FOR UPDATE SKIP LOCKED, safe in every
API process) and acts as the tenant's service principal. A new policy lets that principal move a
`draft` to `generating`, or fail it, and nothing else.

1. Under the record's row lock, a settled record ends the call. A `draft` is moved to
   generating with its dispatch deadline, or failed if the window has passed (it never started).
   A draft that already has a result settles the record as started.
2. A draft that was already generating may have been started by an attempt whose answer was
   lost. The same workflow id is described first. If found, running or ended, the record settles
   as started. If confirmed missing, it is started within the window, or failed after it (by the
   leased reconciler only; a replay past the window only looks). Any other answer leaves the
   record pending.
3. The start uses the persisted route (`taskQueueFor`, ADR-0081), so a ledger draft never falls
   back to the legacy queue. It also uses the draft's own planning run id and the snapshot taken
   at creation (routes, limits, creator). Duplicate workflow ids are rejected
   (`REJECT_DUPLICATE`), so a finished run is never repeated and "already started" counts as
   success.
4. Only a definitive Temporal refusal (`startFailure` = `refused`) fails the draft at once
   (usage measured as zero). An ambiguous or unreachable answer defers the record with backoff
   (30 s · 2ⁿ, at most 600 s). A Temporal outage never turns into a failure, even past the window
   or the draft's dispatch deadline.
5. Recovered hand-offs are audited `plan_draft.dispatch_recovered` (actor `service`); failures
   `plan_draft.failed` with `dispatch: refused`.

### 3. Who owns which outcome

The stranded-draft reconciler (ADR-0062) no longer claims a draft whose dispatch is pending
(`auth.claim_stranded_plan_drafts` replaced). A confirmed workflow that ended without a result
is the outcome reconciler's job, once the dispatch has settled.

### 4. "Confirming dispatch"

`PlanDraft.dispatch` (`{ state, attempts }`, null before 0073) is returned on reads and lists.
While it is `pending`, the objective's plan section shows **Confirming dispatch**. It tells the
founder not to draft again and to reload, and does not show the overdue warning.

### 5. Migrations ready to close in My Work

The work queue derives kind `migration_ready`. There is one item per open consumer migration
(`pending` or `in_progress`) on a deprecated version whose task is accepted, or cancelled where
removal is possible, meaning no other live non-inferred pin of the interface remains in that
environment. The item's identity is the migration: record `consumer_migration`. It shows:

- the consumer, interface version and environment in the title;
- the company, and the consumer's owning project as the project;
- the next action in the detail:
  - the pin it found in that environment and the passing consumer tests it still needs from
    there;
  - a pin that exists only in another environment, for example staging-only for a production
    migration;
  - the active versions to pin, when no pin exists;
  - for a cancelled task, the removal path and the evidence it needs.

It goes to anyone with `catalog.write` (actor: any member). It links to the interface's
lifecycle tab, anchored at the migration's row, which holds the existing completion forms
(`#migration-<id>`). Completion, removal or an executed retirement exception closes the
migration, so the item is gone on the next read. Nothing is stored. Read-only roles and other
tenants get no item.

## Consequences

- One draft, one workflow execution and one paid call per plan, whichever process dies between
  commit, generating and the Temporal start, and however reconcilers and client replays race.
  The integration tests prove each case (`tests/integration/plan-dispatch-recovery.api.test.ts`).
- A plan whose hand-off cannot be confirmed for 15 minutes is not started later. Once Temporal
  answers that it does not exist, the draft fails with "never started". While Temporal stays
  unavailable it remains "confirming dispatch".
- Older API processes keep their old after-commit dispatch for drafts they create (no record);
  those drafts stay covered by the outcome reconciler once generating.
- Push notifications do not include `migration_ready`. It has a lock-screen text, but no opt-in
  kind delivers it.
- The interface page's migration rows carry stable element ids for deep links.
