# ADR-0051: One work queue across companies, and advisory monthly spend targets

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, database, web
- **Requirements:** OPS-002, OPS-003, WORK-001, WORK-002
- **Decision maker:** founder (pre-approved implementation, 2026-11-28)

## Context

A founder running several companies had to open each company and project to find what waits for
them: the approval center listed every pending decision in the tenant but applied only the role
rule to task reviews, and failed runs and blocked tasks were visible only on each project
dashboard. Spend was shown for a rolling seven-day window, with no month view and no way to say
how much a project is expected to spend.

## Decision

### Work queue (`GET /v1/tenants/:tenantId/work-queue`)

1. **A read model, no storage.** Every call reads the authoritative records: the approval-center
   items (`OperationsService.approvals`), tasks, agent runs and task transitions. Nothing is
   cached or copied.
2. **Only what the caller can act on, by each record's own rule.**
   - Approvals: items whose `canDecide` is true — the same rule as the approval center, including
     gated-action policy, minimum approver role and separation of duties (ADR-0033, ADR-0050).
   - Task reviews: tasks `in_review` where the caller is the named reviewer, or no reviewer is
     named and the caller has `task.review`; never the task's creator (WORK-002). The approval
     center's `task_review` items are dropped in favour of these, so a review appears once
     (items are keyed by record type and id).
   - Failed runs: tasks in `failed` whose last run the caller started (or, without a run, that
     the caller created), for a caller with `task.review` (who may move it to ready or cancel).
   - Blocked tasks: tasks in `blocked` that the caller blocked (or created, when a run blocked
     them), for a caller with `task.review`.
     An auditor holds neither `task.review` nor any deciding role, so the queue is empty for them
     but readable (`tenant.read`).
3. **Each item says who can act** (`you`, or a minimum role), when it started waiting, its company
   and project names, and a link target (resource, id, tab). The web maps the target to its page.
4. **Filters and paging.** `company`, `project`, `kind` (`approval`, `task_review`, `failed_run`,
   `blocked_task`), oldest waiting first, keyset cursor on (waiting since, record id). The cursor
   is HMAC-bound to the tenant, the caller and the filters.
5. The organization home shows it as "Needs attention" above Companies, with company and kind
   filters, and "Nothing needs you right now." when empty.

### Monthly spend and targets

6. **Month boundary = UTC calendar month.** `GET /v1/tenants/:tenantId/usage?month=YYYY-MM`
   (default: the current UTC month) covers runs whose `created_at` is in
   `[first day 00:00 UTC, next month's first day 00:00 UTC)`. A run belongs to the month it was
   created in, even if it ended in the next. The current month is reported as in progress
   (month-to-date).
7. **Recorded cost only.** Spend is the sum of `agent_runs.usage.costMicros` (integer
   micro-dollars) where that field is a number. A measured zero (for example a local model) is
   spend of zero. A run whose usage carries no cost figure is counted separately
   (`runsWithoutCost`) and never as zero spend.
8. **Targets are advisory.** `project_spend_targets` holds at most one target per project
   (`monthly_target_micros`, nullable = cleared). Nothing reads it to block, slow or queue a run;
   the Usage tab only labels spend neutral below 80 % of the target, amber ("near target") from
   80 % and red ("over target") from 100 %. Hard limits remain the per-run execution budgets
   (RUN-010).
9. **Writes.** `PUT /v1/projects/:projectId/spend-target` with `{ monthlyTargetMicros: int >= 0 |
null }`, `If-Match` (`"0"` creates; the stored version otherwise; stale → 412, missing → 428),
   owners and admins only (`policy.manage`). Each change writes an audit event
   (`project_spend_target.updated`, from/to version, previous and new target) and an outbox event
   `ProjectSpendTargetUpdated` in the same transaction.
10. **Database (migration 0043).** ENABLE + FORCE RLS; reads need the tenant context and an active
    membership; inserts and updates additionally need an active owner/admin membership and the
    writer to be the caller. Composite FK `(tenant_id, company_id, project_id)` to projects. A
    trigger keeps the row's scope and bumps the version on every update; rows are never deleted
    (a cleared target is `NULL`), so a stale `If-Match` is always detectable. `app_runtime` may
    update only `monthly_target_micros` and `updated_by`.

## Consequences

- The queue costs several tenant-wide reads per call (the approval center plus three task
  queries). Paging is done in memory after filtering. That is fine at the expected size of a
  founder's tenant; a large tenant would need per-source keyset queries.
- Targets are in US dollars like all recorded cost; there is no currency per project.
- Runs from before migration 0015 were backfilled with `costMicros: 0`, so they count as a
  measured zero, not as runs without cost.
