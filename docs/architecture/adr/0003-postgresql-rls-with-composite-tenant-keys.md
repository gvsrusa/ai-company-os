# ADR-0003: PostgreSQL RLS with composite tenant keys

- **Status:** Accepted for M1
- **Date:** 2026-11-16
- **Owner:** Founder (approver) / Lead engineer (author)
- **Requirements:** SEC-001, SEC-012, NFR-001, SAD §5.3

## Context

Service-layer filters alone fail open on a single missed WHERE clause.

## Decision

Every tenant-owned table carries tenant_id, ENABLE+FORCE RLS with policies on `app.tenant_id`, set only via transaction-local `set_config(...,true)`. Composite FKs (tenant_id, parent_id). API connects as `app_runtime` (NOBYPASSRLS, not owner). Migrations run as `aicos_owner`.

## Alternatives considered

ORM filters only; database-per-tenant.

## Trade-offs and costs

Policy/test complexity; FK checks bypass RLS so composite FKs are mandatory.

## Verification

`tests/security/rls.sql.test.ts`, `pool-leak.test.ts`, `db-privileges.test.ts`.

## Re-evaluation trigger

Enterprise customer requires dedicated database tenancy.
