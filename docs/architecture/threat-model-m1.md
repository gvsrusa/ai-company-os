# Threat model — Milestone 1 foundation

Scope: browser ↔ web BFF ↔ API ↔ PostgreSQL, Keycloak. No agents, workers, integrations or
object storage in M1. Method: STRIDE over the trust boundaries in SAD §15.1.

| #   | Threat                                       | Control (where)                                                                                | Evidence                                                         |
| --- | -------------------------------------------- | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| T1  | Cross-tenant IDOR via guessed UUIDs          | Membership-verified tenant context (TenantGuard), RLS requiring active membership, uniform 404 | `tests/security/tenant-isolation.api.test.ts`, `rls.sql.test.ts` |
| T2  | Tenant context set incorrectly by an API bug | RLS checks membership of `app.user_id` in `app.tenant_id`, not just the id                     | `rls.sql.test.ts` "forged context"                               |
| T3  | Context leak through pooled connections      | Transaction-local `set_config(…, true)` only; source scan forbids session-level                | `pool-leak.test.ts`, `tests/boundaries/tenant-context.test.ts`   |
| T4  | Forged/misused JWT                           | jose verify: issuer, audience `aicos-api`, exp/nbf, asymmetric algs only                       | `jwt-verifier.test.ts`, `auth.api.test.ts` (tampered, ID token)  |
| T5  | Session theft via XSS                        | Tokens only in sealed httpOnly SameSite=Lax cookies; CSP                                       | e2e cookie test                                                  |
| T6  | CSRF                                         | SameSite=Lax, Server Actions origin check, POST-only logout                                    | design (ADR-0016)                                                |
| T7  | Open redirect after login                    | `safeReturnTo` same-origin path only                                                           | `session.test.ts`, e2e                                           |
| T8  | Privilege escalation inside tenant           | Role matrix in API; runtime cannot insert memberships; column-level UPDATE grants              | `policy.test.ts`, `db-privileges.test.ts`                        |
| T9  | Audit tampering / spoofed actor              | Append-only trigger, no UPDATE/DELETE grant, policy binds `actor_id` to caller                 | `constraints.test.ts`, `rls.sql.test.ts`                         |
| T10 | Lost update                                  | ETag/If-Match, version trigger, 412 with current version                                       | `m1-api.test.ts`, e2e conflict                                   |
| T11 | Duplicate creation on retry                  | Idempotency keys per user, same-transaction record, race fallback                              | `m1-api.test.ts`                                                 |
| T12 | Info leak in errors/logs                     | Problem filter hides internals; pino redaction of auth/cookies                                 | `errors.test.ts`                                                 |
| T13 | Abuse of tenant creation                     | Per-user rate limit (single-instance)                                                          | `rate-limit.test.ts`                                             |
| T14 | Secrets in repo                              | gitleaks on history; DEV-ONLY labelled local credentials                                       | `pnpm verify`                                                    |
| T15 | Vulnerable dependencies                      | `pnpm audit --audit-level=high`; exact pins                                                    | `pnpm verify`                                                    |

## Accepted risks (M1, revisit before beta)

- **Tenant slug enumeration:** slugs are globally unique, so 409 reveals that a slug exists.
  Low value; revisit if slugs become sensitive.
- **`auth.upsert_oidc_user` trusts its caller:** the runtime role can create or rename user rows
  for any issuer/subject. Only called after JWT verification. Mitigation if needed: issuer
  allowlist table.
- **Rate limiter is in-process:** correct only with a single API instance.
- **CSP allows `'unsafe-inline'` scripts** for Next.js bootstrap; move to per-request nonces.
- **Readiness port is protected by network placement, not authentication.**
- **Owner role can `ALTER TABLE … NO FORCE ROW LEVEL SECURITY`:** FORCE RLS cannot stop the
  owner; migration credentials are privileged and must be protected accordingly.
