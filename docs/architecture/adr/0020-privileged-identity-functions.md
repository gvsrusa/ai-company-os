# ADR-0020: Privileged identity functions

- **Status:** Proposed default
- **Date:** 2026-11-16
- **Owner:** Founder (approver) / Lead engineer (author)
- **Requirements:** SAD §5.3 'system identity exception', §7 follow-up 2

## Context

Users are global; memberships must be checked before tenant context exists; listing a caller's memberships spans tenants.

## Decision

Schema `auth` with SECURITY DEFINER functions owned by `aicos_owner`, `search_path` pinned: `upsert_oidc_user`, `membership_role(tenant)`, `my_memberships()`. They read the caller from transaction-local `app.user_id`, which the API sets only after JWT verification. `app_runtime` has no direct grant on `users`.

## Alternatives considered

Grant app_runtime SELECT on users/memberships (broad cross-tenant read).

## Trade-offs and costs

Security-definer code must be reviewed like auth code.

## Verification

`tests/security/rls.sql.test.ts`, `db-privileges.test.ts`.

## Re-evaluation trigger

Introduction of service principals (M3).

## Amendment 2026-11-17 (independent security review)

- Runtime RLS policies now require `auth.is_active_member()` in addition to the tenant id, so a
  mis-set `app.tenant_id` alone exposes nothing (review finding M1).
- Tenants and memberships are created only through `auth.create_tenant(slug, name)`, which
  inserts the tenant and the caller's active owner membership; `app_runtime` has no INSERT on
  either table. The owner role gets narrow bootstrap INSERT policies only.
- Default privileges for `aicos_owner` revoke EXECUTE on new functions from PUBLIC (finding M2).
- Audit inserts must name the verified caller as `actor_id` (finding L2).
- `search_path` is `pg_catalog, pg_temp` on every SECURITY DEFINER function.
