# ADR-0017: Tenant selection via X-Tenant-Id header

- **Status:** Accepted (user decision 2026-11-16)
- **Date:** 2026-11-16
- **Owner:** Founder (approver) / Lead engineer (author)
- **Requirements:** SAD §5.1, §8.1

## Context

SAD routes such as `/v1/companies/:companyId` carry no tenant, but RLS requires tenant context before any lookup.

## Decision

Routes without a tenant path segment require `X-Tenant-Id`. The API validates the UUID, resolves the caller's active membership through `auth.membership_role`, then sets tenant context. A resource in another tenant is invisible under RLS and returns the same 404 as a non-existent one. Missing header → 400 `tenant_context_required`.

## Alternatives considered

Nest all routes under /v1/tenants/:id (contract change); SECURITY DEFINER id→tenant lookup (privileged bypass and existence oracle).

## Trade-offs and costs

Clients must track the selected tenant.

## Verification

`tests/security/tenant-isolation.api.test.ts`.

## Re-evaluation trigger

Cross-tenant/company features (SAD §13.2A future inter-company model).
