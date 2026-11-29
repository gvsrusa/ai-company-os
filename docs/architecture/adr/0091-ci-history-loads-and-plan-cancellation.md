# ADR-0091: Load every CI attempt of a release revision; cancel a plan before it spends

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, database, integrations, worker, contracts, web
- **Amends:** ADR-0085 (GitHub Actions attempts), ADR-0086 (durable planning dispatch),
  ADR-0059 (plan drafts)
- **Requirements:** LIF-009, OPS-003, ORG-003, RUN-003, NFR-002
- **Decision maker:** founder (pre-approved implementation, 2026-11-28)

## Context

1. **CI history had holes.** GitHub's run listing (`/actions/runs?head_sha=`) shows only each
   run's latest attempt. When the first sync saw attempt 3, attempts 1 and 2 were never
   recorded, even though GitHub still had them. Sync discovery is also limited to the head and
   merge commits of the 20 most recently tracked pull requests. Both matter when someone
   investigates an older release that only passed after a rerun.
2. **A queued plan could not be withdrawn.** Durable dispatch (ADR-0086) resumes a hand-off
   after an outage. If the objective changed while the UI said "Confirming dispatch", the same
   durability could send an obsolete paid planning call once the worker came back.

## Decision

### 1. Load CI history (migration 0078)

- `POST /v1/builds/{id}/ci-history` and `POST /v1/deployments/{id}/ci-history` ("Load CI
  history" on the Builds table and the deployment page). They need `integration.manage`, the
  same as a build sync. The call reads the subject's own repository and revision, whatever pull
  requests are tracked.
- The call reads the revision's run listing (at most 5 pages). It then reads every earlier
  attempt that is not recorded yet through
  `GET /repos/{o}/{r}/actions/runs/{id}/attempts/{n}` (`getWorkflowRunAttempt`). It reads at
  most the 100 latest attempts of each run, makes at most 30 GitHub requests per load and
  stops after 45 s.
- An answer is accepted only when its run id, attempt, head SHA and `repository.full_name` are
  exactly the ones asked for. Anything else is a `mismatch`. A 404 is `missing`, meaning GitHub
  no longer has that attempt. Any other refusal is `refused`. All three are shown as gaps. A gap
  never becomes a build, no result is inferred for it, and no artifact is copied from another
  attempt.
- A rate limit, an outage or a refused credential stops the load. A spent budget also stops it.
  Every attempt left unread is `not_read`, and the result is `interrupted` or
  `budget_exhausted`. Loading again resumes: recorded attempts are skipped, and gaps from the
  previous load are retried last.
- Builds are written by the build sync's own code path (`upsertRun`, shared with
  `syncBuilds`). It takes the per-run lock `build_run_lock` and writes attempts in one order.
  It applies the legacy identification rules: a build with an unknown attempt is matched by the
  same start time, or as attempt 1 when no start time contradicts it. Terminal history is never
  rewritten. Deployments keep the build they reference.
- `ci_history_loads` holds one immutable row per load. The row records the subject (exactly one
  of build or deployment, composite FKs), the revision, the **listing coverage**
  (`complete`/`partial`/`unavailable`) and the **attempt coverage** per attempt. The attempt
  outcomes are `fetched`, `listed`, `already_recorded`, `missing`, `refused`, `mismatch` and
  `not_read`. The row also records the result (`complete`, `gaps`, `budget_exhausted`,
  `interrupted`) and the request count. The table has ENABLE+FORCE RLS: current tenant and
  active member, and a row is inserted only by the person loading.
  `GET /v1/applications/{id}/ci-history` returns the latest load of each revision. The Releases
  tab lists those loads with the outcome of each attempt.

### 2. Cancel generation (migration 0078)

- `POST /v1/plan-drafts/{id}/cancel` requires If-Match. Only the creator or an owner/admin may
  cancel. Both rules are enforced in the API (403) and by a restrictive RLS policy on the
  cancelled row. A stale version gets 412. A ready, failed or applied draft gets 409. Another
  tenant gets 404. Cancelling a cancelled draft returns it unchanged.
- `plan_drafts.status` gains `cancelled`, which is final. It is set with `cancelled_at`,
  `cancelled_by` and `cancelled_after_call`. Only `draft>cancelled` and `generating>cancelled`
  are allowed, and the worker may make neither transition. A pending `plan_dispatches` record
  becomes `cancelled` (final), so the after-commit dispatch, a client replay and the reconciler
  all treat it as settled.
- **The fence.** A trigger on `model_spend_reservations` inserts runs inside
  `auth.model_spend_reserve`. For a planning run it takes `plan_generation_lock(draft)` and
  requires the draft to be `generating`. Cancellation takes the same lock first. The lock order
  is generation lock, then dispatch record, then draft row. A reservation takes the generation
  lock before the draft's FK key lock, so the two cannot deadlock. The decision is therefore
  serialized:
  - When cancellation commits first, no call is ever authorized again: fallback routes, the
    month re-authorization and a workflow whose start was in flight are all refused.
  - When a reservation commits first, cancellation sees it and records
    `cancelled_after_call = true`.
- **A call already in flight** keeps its ledger charge (settled from usage, or ambiguous). The
  worker records the call's usage on the cancelled draft once. That is the only change allowed
  on a cancelled draft. The worker inserts no tasks and makes no further call. The worker also
  re-reads the draft before each route and treats a fence refusal as "not sent".
- `PlanDraft.cancellation` returns `{ cancelledAt, cancelledBy, afterCall, calls,
  settledMicros, unresolvedMicros }` from the ledger. The plan section offers **Cancel
  generation** with a confirmation. A cancelled draft shows one of two messages: "no model call
  had been authorized, nothing was spent", or "a call had been authorized; its charge is kept
  and its answer is discarded".

## Consequences

- An investigated release shows every attempt GitHub still has, and each one that could not be
  recorded is named with a reason. Listing coverage is reported separately from attempt
  coverage.
- A load spends at most 30 GitHub requests, and a long history takes several loads.
- A plan cancelled before authorization costs nothing. A cancelled plan never produces
  applicable tasks.
- Monthly usage (`usage.service.ts`, stream D) counts drafts with `status <> 'draft'` as
  planning runs. A cancelled draft therefore counts as a plan, with a measured cost of zero or
  with its actual or ambiguous usage. Cost totals are correct.
