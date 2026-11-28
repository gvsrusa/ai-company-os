# ADR-0067: Planning runs use the founder's stored model credential

- **Status:** Accepted
- **Date:** 2026-11-28
- **Owner:** worker, database
- **Requirements:** ORG-003 (objectives), RUN-003 (model routes), INT-001 (secret store),
  NFR-002 (tenant isolation)
- **Amends:** ADR-0059 (planning runs), ADR-0047 (who may read a stored secret)
- **Decision maker:** founder (pre-approved implementation, 2026-11-28); migration approved by
  the round-4 lead

## Context

A company model endpoint may name its key as `vault:NAME`, a secret in the company's encrypted
store (ADR-0047). Task runs resolve it in the platform worker, in the run's transaction, through
the run-bound policy on `tenant_secrets` (the run's company, keyed by `agent_runs`). Planning
runs (ADR-0059) have no `agent_runs` row: they are bound by `plan_drafts.planning_run_id`, so
that policy showed them no secret and the planner resolved only `env:` references from its own
process. A founder who stored the model key in the secret store could run tasks but not plan.

## Decision

1. **Shared resolver.** Planning resolves the endpoint credential with the same worker resolver
   as task runs (`resolveInTx` in `apps/worker/src/vault.ts`), per use, in the planning run's
   transaction, never cached, and hands the value to the model adapter only. `env:` references
   are resolved the same way as for task runs.
2. **Narrow run-bound access (migration 0054).** Two policies on `tenant_secrets` for
   `aicos_worker` (read; and update of `last_used_at`, the only granted column) allow a row only
   when the current planning run's draft:
   - belongs to the current tenant and to the secret's company,
   - is still `generating`, and
   - records a route `openai-compatible:<alias>:<model>` whose alias is exactly that of a model
     endpoint of the same company whose credential is exactly `vault:` + the secret's name.

   The route is compared part by part (`split_part`), never with `LIKE`. A planning run sees no
   other secret of its company (narrower than an agent run), none of another company or tenant,
   and none once the draft is ready or failed. Column grants are those of 0031.

3. **Actionable failure.** If the credential cannot be used (revoked, missing, store not
   configured, unreadable, or an `env:` name the worker lacks), the route is skipped without a
   model call and, when no later route succeeds, the draft fails with a reason naming the
   endpoint alias, the reference and what to do (for example: "The model endpoint "x" uses the
   credential vault:KEY, which was revoked. Set a new value for the company secret KEY, or point
   the endpoint at another credential, then generate the plan again.").
4. **No values outside the adapter.** The resolver's errors are value-free by construction
   (ADR-0047); the failure reason, logs and workflow history carry only names. The activity's
   input is the signed envelope and its result the outcome word.

## Consequences

- Recording the use (`last_used_at`) runs in its own short transaction (ADR-0047 decision 6) and
  matches only while the draft is generating; if the draft finishes first, only the use time is
  lost (fails closed).
- Private worker pools are unchanged: they never receive secret-store material.
- Tests: `tests/integration/planning-credentials.api.test.ts` (vault credential works; unrelated
  endpoint's, another company's and another tenant's secrets unreadable; exact route match; a
  finished draft reads nothing; revoked credential fails actionably; no value in drafts, workflow
  history or logs).
