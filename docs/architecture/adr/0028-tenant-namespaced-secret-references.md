# ADR-0028: Tenant-chosen secret references are namespaced per tenant

- **Status:** Accepted (M6 security review fix)
- **Date:** 2026-11-17
- **Requirements:** SEC-001, SEC-003, INT-001

## Context

Connections store a secret _reference_ such as `env:NAME` (ADR-0024 / SEC-003), never the secret itself.

The reference comes from the request body. The API and the worker are shared processes, and any tenant owner could reference _any_ variable in their environment, for example `env:GITHUB_TOKEN` (the platform's token), another tenant's variable, or `env:DATABASE_URL`. This let a tenant use credentials that are not theirs. The M6 security review rated it High.

## Decision

A tenant may resolve only:

- references in its own namespace, `env:T_<tenant id without dashes, upper case>_<NAME>`; or
- references the operator lists explicitly in `SHARED_SECRET_REFS` (comma-separated) of the process that holds the secrets. This is meant for single-organization installs, such as local development.

Where it is enforced:

- On connection creation (`validation_failed` naming the offending field).
- On every resolution: connection verify, repository verify, PR refresh, webhook signature check, and the worker's coding runs.

Enforcement uses `resolveTenantSecret` / `tenantMayUse` in `packages/integrations`.

Platform-level references are not tenant-chosen and continue to use plain `resolveSecret`. An example is `SERVICE_TOKEN_SIGNING_KEY_REF`.

## Consequences

- Multi-tenant installs leave `SHARED_SECRET_REFS` empty, and each tenant's credentials are provisioned under its own prefix.
- `.env.example` shares `env:GITHUB_TOKEN` for local development and labels it dev-only.
- A vault provider later replaces the `env:` prefix check with per-tenant paths. The API stays the same.
  (Done in ADR-0047: `vault:NAME` references to a company's encrypted secrets, alongside `env:`.)

## Verification

- `packages/integrations/src/integrations.test.ts`: own namespace, shared ref, platform ref refused, other tenant's namespace refused.
- `tests/integration/engineering.api.test.ts`: `env:GITHUB_TOKEN`, `env:DATABASE_URL`, another tenant's prefix and `env:PATH` as webhook secret are all rejected with 400.
