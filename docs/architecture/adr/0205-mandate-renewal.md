# ADR-0205: Renewing a mandate for more time only

- **Status:** Accepted
- **Date:** 2026-12-01
- **Amends:** ADR-0201
- **Source:** tasks/todo.md R6 (renewal and re-evaluation parts), 4a (renewable consent)

## Decision

1. `POST /v1/mandates/{id}/renew {expiresAt}` (If-Match; sponsor or owner/admin) extends an
   active mandate by up to 31 days from now. It keeps every term and the spend its runs already
   used, and records an immutable `run_mandate_renewals` row (migration 0188). The guard allows a
   later `expires_at` only together with that row in the same transaction.
2. Sending any other term with a different value (operations, budget, share, agent, reviewer) is
   refused with 409 `mandate_change_requires_consent`: broader authority needs a new mandate the
   sponsor approves, following the expiry-only renewal precedent of ADR-0190.
3. Terms are re-evaluated when a child is created: the handoff refuses when the mandate is revoked
   or expired, the sponsor can no longer start runs (suspended or demoted), or the reviewer agent
   is no longer active; and at every effect through `mandate_fence()`.

## Not yet

Delegated downstream credentials per sponsor (R8), several reviewers or graders competing for the
remaining budget (4a), and service-owned agents with their own accountable owner.
