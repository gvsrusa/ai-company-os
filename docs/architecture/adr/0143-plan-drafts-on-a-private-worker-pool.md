# ADR-0143: Let a planner on a private worker pool draft a plan there

- **Status:** Accepted
- **Date:** 2026-11-29
- **Owner:** database, api (planning), worker, web
- **Amends:** ADR-0059 (task plan drafts), ADR-0046 (pool job lease), ADR-0091 (plan
  cancellation), ADR-0132 (pool job feature matching)
- **Requirements:** RUN-012, ORG-003, WORK-002, RUN-003, RUN-008

## Context

A team can run coding work on its private worker pool, but the objective page hid every
pool-backed AI employee from the planner picker and `createDraft` refused one ("planning runs only
on the platform worker"). A team whose approved model is reachable only from its pool could not
get from an objective to a first proposed task.

A planning call is different from a run's model step in two ways that matter here. It is one call
with no tools and no follow-up step, so there is nothing to retry into. And a run's pool job is
offered again when its lease runs out (up to three leases, ADR-0046), which for a planning call
would mean a second paid model call after the first may already have reached the provider.

## Decision

- **Pinned pool.** Migration 0129 adds `plan_drafts.worker_pool_id`: the selected employee's pool,
  pinned at creation together with what the draft already pins (employee version, instructions,
  routes, limits). A trigger refuses any change. The API checks at creation that pools are enabled,
  that the pool is active, and that a worker whose release can make a planning call was seen in the
  online window: none seen is `pool_offline` (503), only other releases is `pool_worker_outdated`
  (409, naming `aicos-private-worker/0.6.0` and the versions running). The draft and its summary
  carry `workerPool: { id, name } | null`.
- **One job kind, `plan_step`.** `pool_jobs.plan_draft_id` (composite FK to the draft) is the
  third possible owner of a pool job (exactly one of run, baseline check, draft). The planning run
  (`app.run_id` = the draft's planning run id, from its signed envelope) may create and follow only
  its own draft's job, for the draft's pinned pool and company; it may read only that pool's row.
  The insert fence takes the draft's generation lock (the one cancellation and every spend
  authorization take) and refuses unless the draft is generating and the job's pool is the pinned
  one; the job's deadline is the planning run's own time limit.
- **Input.** `{tenantId, planningRunId, draftId, route, endpoint, messages: [system, user],
maxOutputTokens, timeoutMs}`, strict on both sides. There is no tool field: the pool sends an
  empty tool list whatever it receives. The endpoint is sent as coordinates with an `env:`
  credential reference that the pool resolves from its own environment. A `vault:` credential is
  never sent to a pool, so that route is refused with a message saying how to fix it.
  `maxOutputTokens` is the planning run's allowance from its pinned token limit (ADR-0119). The
  pool sends the smaller of that value and its own cap.
- **Compatible worker only.** A `plan_step` job needs the feature `plan_call` (generated `needs`,
  release 0.6.0). The ADR-0132 rule is that an unrecognized version lacks nothing. This feature is
  an exception: only a recognized release that has it may take the job. A worker that refused the
  job after leasing it would leave the job lost. The lease function knows the feature. Without a
  verdict from the API, an `unknown` version lacks `plan_call`.
- **Leased at most once.** The lease claim never offers a `plan_step` job again. A lease that runs
  out expires the job (`PoolJobLeaseLost`) in the lease function and in the planning run's own
  wait loop. The job guard refuses any `leased → queued` change of a planning job.
- **Spend and usage.** The call is authorized on the spend ledger as a pool call (zero hold; a paid
  route under the draft's cost budget is refused, ADR-0069) under the same key as a platform
  planning call (`plan:1:<route>`), so a repeated attempt finds `existing` and sends nothing.
  Outcomes:
  - never leased (pickup window, deadline, passed over): the hold is released, usage stays
    measured, and the reason says `pool_offline` or `pool_worker_outdated`;
  - leased and no answer (lease lost, the pool failed the job, invalid result, time limit while
    working): the hold stays ambiguous and usage is unknown. The draft fails, and the call is never
    sent again or sent to a fallback route;
  - the pool reported a provider failure: the hold stays ambiguous and usage is unknown. Only a
    failure the pool calls transient falls back to the next route, as on the platform;
  - an answer: it is re-validated with the pool contract, settled from its usage, and then passes
    the platform's own checks (no tool calls, token and cost limits, `length`/empty/content-filter
    completion, strict plan parsing).
- **Cancellation and supersession.** When a draft leaves `generating` (cancelled by a person,
  failed by the worker or the reconciler), a trigger cancels its open job in the same transaction.
  The pool's renewal and its late answer are then refused (409). A repeated answer is refused the
  same way, and another pool's or tenant's token gets 404. The planning run's existing finish path
  records the call's usage once and never turns a late answer into tasks.
- **Review unchanged.** A ready draft is edited, handed off and applied exactly as before. No task
  exists until a person applies it.
- **Web.** The planner picker lists active pool employees, labelled "private worker pool". A draft
  shows "on private worker pool <name>".
- The private worker reports `aicos-private-worker/0.6.0`.

## Consequences

- A team whose approved model is reachable only from its pool can plan. The planning workflow still
  runs on the platform's spend-ledger worker; only the model call moves to the pool.
- A lost lease costs one planning attempt (usage unknown) instead of risking a second paid call.
  The founder generates the plan again.
- Older private workers keep working for runs and are never given a planning call. The pool page
  lists a waiting planning call like any other job that was passed over.
