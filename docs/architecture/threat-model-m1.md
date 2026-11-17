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

## Additions for M3–M4

| #   | Threat                                                              | Control                                                                                            | Evidence                                       |
| --- | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| T16 | Agent escalates beyond its grants (prompt injection, invented tool) | Server-side intersection of agent ∩ policy ∩ implemented tools, re-checked per call                | `runtime.api.test.ts` denied-tool case         |
| T17 | Worker touches another run/tenant                                   | Run-bound `aicos_worker` RLS + HMAC work envelope                                                  | `worker-rls.sql.test.ts`, forged envelope test |
| T18 | Agent marks its own work accepted                                   | DB trigger forbids worker transitions to accepted; API human-only                                  | `worker-rls.sql.test.ts`, task tests           |
| T19 | Generated code escapes the sandbox                                  | No network, read-only root, non-root, caps dropped, limits, no host mounts or env                  | `sandbox.test.ts`                              |
| T20 | Path traversal / symlink writes from model-supplied paths           | Normalized relative paths, `.git`/`.github`/`node_modules` blocked, no symlinks                    | `workspace.test.ts`, live coding test          |
| T21 | Credential leakage to models, logs or PRs                           | Secret references only; token never enters the sandbox; redaction in PR body/errors                | `integrations.test.ts`, engineering tests      |
| T22 | Forged/replayed webhooks                                            | HMAC over raw body, per-connection secret, delivery dedupe, uniform 401                            | `engineering.api.test.ts`                      |
| T23 | Malicious design prototype (XSS, beacons)                           | Rendered with CSP `default-src 'none'`, offline context, all requests aborted; HTML served as text | `renderer.test.ts`                             |
| T24 | Invitation code guessing or reuse                                   | 192-bit codes, hash only, single use, expiry, per-user rate limit                                  | `invitations.api.test.ts`                      |

Accepted risks (M3–M4): Docker is not a hostile multi-tenant boundary (ADR-011; move to microVMs before shared untrusted execution); Temporal history stores prompts and tool results (retention to be defined); GitHub token scope is the user's PAT/OAuth scope, wider than needed — use a GitHub App with per-repository installation before beta.

## Additions for M5–M6 (including the M6 security review)

| #   | Threat                                                                                                                                         | Control                                                                                                                                                                            | Evidence                                             |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| T25 | A tenant references the platform's or another tenant's secret (`env:GITHUB_TOKEN`)                                                             | Tenant namespace `env:T_<tenant>_…` or operator-shared list only; enforced at creation and at every resolution (ADR-0028)                                                          | `integrations.test.ts`, `engineering.api.test.ts`    |
| T26 | Prototype markup moves the CSP out of `<head>` (e.g. `<header>`) and runs scripts that fake the accessibility gate or hang the shared renderer | CSP delivered as an HTTP response header via route fulfilment; every `evaluate` is time-bounded                                                                                    | `renderer.test.ts`                                   |
| T27 | Self-approval across the reuse workflows                                                                                                       | Requester ≠ grant decider; proposer ≠ change approver; requester never takes provider decisions; provider actors never verify the consumer side; DB CHECKs on grants and proposals | `reuse.api.test.ts`, `m6-acceptance.api.test.ts`     |
| T28 | Unblocking consumers with irrelevant evidence                                                                                                  | Delivery evidence must be in the same company and about the delivered version or the provider's task, runs or PRs                                                                  | `reuse.api.test.ts`                                  |
| T29 | Consuming another interface's approved proposal                                                                                                | The gate checks interface and contract digest on every path; `markPublished` is scoped to the interface                                                                            | `reuse.api.test.ts`                                  |
| T30 | Leaked service credential                                                                                                                      | Secret is shown once and stored as SHA-256; credential revocation; 5-minute tokens; grant revocation is effective at the next exchange                                             | `reuse.api.test.ts`                                  |
| T31 | Audit trail read by members or other tenants                                                                                                   | API action `audit.read`, plus an RLS policy that checks the role in the database                                                                                                   | `db-privileges.test.ts`, `m6-acceptance.api.test.ts` |
| T32 | Design token values break out of the CSS value context into prototype or implementation renders                                                | Strict per-type token grammar, final safe character class re-checked at render, injection via CSSOM `setProperty` (no stylesheet text), computed value read back (ADR-0040)        | `renderer.test.ts`, `design-system.test.ts`          |

Repository archives containing symbolic or hard links are refused before extraction (`assertNoLinks`, `workspace.test.ts`), which closes the symlink-then-write path the M6 review flagged as plausible.
