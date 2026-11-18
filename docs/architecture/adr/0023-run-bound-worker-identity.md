# ADR-0023: Run-bound worker database identity and signed work envelopes

- **Status:** Proposed default (M3)
- **Date:** 2026-11-17
- **Requirements:** SAD §5.1 (execution worker identity), §5.3 ("worker jobs recreate scoped context
  from a signed, validated work envelope"), RUN-006, SEC-002, WORK-005

## Context

The worker is not a tenant member, so the member-based RLS policies cannot apply to it, yet it
must never become a tenant-wide superuser.

## Decision

- Separate database role `aicos_worker` (no BYPASSRLS, no ownership).
- Every worker policy is anchored on `auth.current_run_id()`: the worker sees and changes only
  its run, that run's task and agent, its own events, and read-only catalog data of the run's
  company. It has no access to users, memberships, tenants or companies.
- Audit rows it writes must name the run's agent; it cannot write as a human.
- A database trigger enforces the task state machine. The worker can move a task only from
  `running`, never to `accepted`.
- The API signs `{runId, tenantId, exp}` with HMAC-SHA256 (`WORKER_ENVELOPE_KEY`).
  - The worker verifies the signature before setting any database context.
  - Forged, expired or tampered envelopes fail as non-retryable.

## Alternatives considered

- **Worker calls back into the API with a service token:** adds a service-auth path and network hop for every event.
- **Worker uses `app_runtime` as a pseudo-member:** this would weaken the membership predicate.

## Trade-offs and costs

- The envelope key is shared by the API and the worker and must be rotated together.
- Policies use subqueries on `agent_runs`.

## Verification

- `tests/security/worker-rls.sql.test.ts`: confinement, transitions, audit actor binding.
- The forged-envelope test in `runtime.api.test.ts`.

## Re-evaluation trigger

- Customer-hosted workers (P1), which need mTLS/workload identity, not a shared key.
