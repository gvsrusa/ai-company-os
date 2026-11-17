# ADR-0027: The approval center is a read model; reconciliation runs on demand; the audit trail is readable by role

- **Status:** Proposed default (M6); decision 1 amended by ADR-0033 (generic approval requests for gated actions); decision 4 amended by ADR-0037 (scheduled reconciliation as the service principal, drift findings)
- **Date:** 2026-11-17
- **Requirements:** OPS-001, OPS-002, OPS-003, NFR-011; SAD §8.1 (M6 routes), §9.2, §12.3, §18

## Context

SAD §8.1 sketches `/v1/approvals/:id/decisions` over a generic `approvals` table (§9.2: "exact action
target, requested principal, evidence digest, policy version").

Every human decision that exists in the product today already has its own record, rules and evidence:

- change proposals
- access grants
- capability requests
- task reviews

The platform performs no production deployments, destructive operations or money movement. Those are the OPS-003 cases a generic approval would guard.

## Decisions

1. **Approval center = read model.** `GET /v1/tenants/:tenantId/approvals` lists every pending decision in the tenant.
   - Each item carries `canDecide`, computed from the role and the "not your own request" rule.
   - The decision is taken on the owning resource's endpoint, which re-checks everything. The list never authorizes anything.
   - A generic `approvals` table and `/v1/approvals/:id/decisions` are deferred until the first action that has no record of its own, such as a production deployment.
   - **Amended by ADR-0033:** the first such action (a pull request merge) introduced
     `approval_requests` with `/v1/approval-requests/:id/decisions` and `/execute`. The center
     lists them as `gated_action` items; records with their own lifecycle keep it.
2. **Audit trail is readable by role, enforced twice.**
   - The API requires the `audit.read` action (owner, admin, auditor).
   - Migration 0008 grants `app_runtime` SELECT behind a row policy that checks the tenant, active membership _and_ `auth.membership_role(...) IN ('owner','admin','auditor')`.
   - Rows remain append-only.
3. **Operations summary** (`GET /v1/tenants/:tenantId/operations`): computed live from runs, tasks, PRs, repositories and webhook deliveries.
   - Usage is attributed per project from the runs' recorded token counts.
   - No money cost is shown: local models have none, and no price table exists to multiply by.
4. **Reconciliation on demand.** `POST /v1/companies/:companyId/reconciliation` (`integration.manage`) re-reads, in batches of 50:
   - PRs that a webhook invalidated, or that were last observed over 1 hour ago;
   - repositories last observed over 24 hours ago.

   Each item succeeds or fails independently. Failures are returned and audited, never swallowed. Scheduled reconciliation needs a non-human service identity with tenant context, which this ADR does not introduce.
   - **Amended by ADR-0037:** the same reconciliation also runs on a per-company schedule as the
     tenant's service principal (ADR-0036), records every run, and adds drift detection
     (`drift_findings`) for API specs in source, repositories, dependencies and consumers.

## Alternatives considered

- **A generic approvals table now.** It would duplicate four state machines and their rules, and two sources of truth for one decision is a correctness risk.
- **A worker cron across tenants.** This needs a BYPASSRLS role or a per-tenant service principal. It is deferred, and the on-demand path is the same code a scheduler would call.

## Re-evaluation triggers

- The first deployment or destructive tool.
- An operator asks for unattended reconciliation.

## Verification

- `tests/integration/m6-acceptance.api.test.ts`
- `tests/security/db-privileges.test.ts`: a member sees no audit rows, enforced at the DB level.
