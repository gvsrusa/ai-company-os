# ADR-0062: Planning spend, stranded plans and launching an applied plan

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** api, worker, database, contracts, web
- **Requirements:** OPS-002, OPS-003 (spend), ORG-003 (objectives), WORK-002 (provenance),
  RUN-003/RUN-013 (metered, previewed runs), NFR-002 (tenant isolation)
- **Amends:** ADR-0059 (consequences on spend and stranded drafts), ADR-0051 §7 (what spend is)
- **Decision maker:** founder (pre-approved implementation, 2026-11-28)

## Context

ADR-0059 recorded planning usage on the draft only, so the monthly report and project targets
(ADR-0051) ignored it; migration 0046 defaulted the usage to zero, so a draft whose call timed
out could not be told from a measured free call. A draft is handed off by setting it
`generating` and then starting its workflow: a crash in between, or a workflow that ended without
writing a result, left the draft generating forever. And applying a plan created proposed tasks
that a person then had to assign and start one by one.

## Decision

### Planning spend (migration 0048)

1. `plan_drafts.usage_measured` records whether the planning run's usage is known. The worker
   sets it when it finishes the draft: true only when every model call it made returned a
   response with usage (a measured zero counts); a call that ended without a response (timeout,
   dropped connection) may have been billed, so the run's usage is unknown. Drafts from before
   0048 are unknown. A guard lets it change only when the run ends.
2. `GET /v1/tenants/:tenantId/usage` adds, per project and in totals, `planningRuns`,
   `planningCostMicros` (measured usage only), `planningRunsWithoutCost` and `totalCostMicros`
   (execution + planning). A draft counts once, in the UTC month it was created, when it was
   handed to the worker (status ≠ `draft`). `costMicros`/`runs`/`runsWithoutCost` keep their
   meaning (execution runs). The advisory target is compared with the total. Cost per accepted
   task (`delivery-cost`) stays attributed to task runs only.

### Stranded drafts (migration 0048)

3. `dispatch_deadline` is set once, at hand-off: now + run budget + 900 s (past the workflow's
   own execution timeout of budget + 600 s, so a live run always ends first).
4. `PlanDraftReconciler` (API, every process, every 60 s) leases drafts still generating past the
   deadline through the definer `auth.claim_stranded_plan_drafts` (FOR UPDATE SKIP LOCKED, claim
   token, 120 s lease; the same pattern as the push sender and reconciliation scheduler). The
   lease columns never make a new draft version. Each draft is then handled as its tenant's
   service principal under RLS; a dedicated policy lets the service principal move only a
   generating draft, only to failed.
5. It describes the deterministic workflow `plan-draft-<planningRunId>`:
   - not found → failed, "never started"; no model call can have happened, usage measured zero;
   - completed, failed, cancelled, terminated or timed out → failed with the status; usage
     unknown;
   - running, or Temporal unavailable/any other error → inconclusive: nothing changes; the lease
     lapses and a later pass looks again.
     The failing update is conditional on `status = 'generating'`, so a result the worker recorded
     meanwhile always stands; `failed` stays final (guard trigger). The reconciler never starts or
     retries a workflow, so it never repeats a billable model call. The UI shows the reason and
     "Draft again" (same planner and project).

### Launching an applied plan

6. `GET /v1/plan-drafts/:id/launch` (`company.read`) lists the created tasks with their version,
   open dependencies and launch record. `POST /v1/plan-drafts/:id/launch` (`run.start`,
   optional Idempotency-Key) takes `{items: [{taskId, agentId, repositoryId?, expiresAt?,
expectedVersion}]}`. The draft must be applied (409); items must be tasks it created (400);
   any item whose task version differs from `expectedVersion` refuses the whole request (412,
   nothing launched).
7. Readiness is the run preview (`RuntimeService.previewRun`) for that employee, ignoring only
   "not ready" (this launch makes a proposed task ready) and "dependency open" (that task gets an
   intent). In one transaction, per item under a savepoint: attach the repository when given (a
   repository of the project, before any run), then either move a proposed task to ready and
   start it through `RuntimeService.createRun` (the same start the task page makes; dispatched
   after commit), or, when it waits for open work, record a one-shot run intent (ADR-0056) bound
   to the task version (expiry ≤ 7 days, default 7). A refusal (readiness, a race caught by
   createRun, an existing intent) is reported per item and changes nothing for that task.
8. `plan_draft_launches` (one row per task launched from a draft, never changed or deleted,
   ENABLE + FORCE RLS, composite FKs to draft, task, agent, run and intent) records the reviewed
   task version, employee and outcome. A launch request finds these first: a task already
   launched is reported `already_launched` and nothing new is created, with or without an
   Idempotency-Key; with a key, a replay returns the stored answer. Applying a draft alone
   still starts nothing.

## Consequences

- Planning runs still do not write `model_call_stats` (ADR-0059).
- A hand-off that fails with an error from Temporal leaves usage unknown (the start may have
  reached the server); a confirmed missing workflow found later is measured zero.
- A launch that refuses some items leaves them as proposed; launching them again later is
  allowed. Tasks launched from the plan are then managed on their task pages as usual (an intent
  can be cancelled there; a later change of the task voids it).
- The reconciler interval and lease are constants, not configuration.
