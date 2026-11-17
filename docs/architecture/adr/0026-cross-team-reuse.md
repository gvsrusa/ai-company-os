# ADR-0026: Cross-team reuse — access grants, service tokens, change gate, capability requests

- **Status:** Proposed default (M5); extended by ADR-0039 (portfolio: CAP-012..015, LIF-008)
- **Date:** 2026-11-17
- **Requirements:** LIF-006, LIF-007, INT-009, INT-010, CAP-001..011, NFR-012, SEC-010, SEC-011

## Decisions

1. **Naming.** PRD §14.1 says `access_grants`; SAD §7.1 says `integration_grants`. We use
   `access_grants`. The grant is about application access, not the Integration Hub. SAD §26 records the rename.
2. **Grant shape.** One grant covers one consumer application, one interface, one environment, and a
   sorted set of `METHOD /path` operations.
   - Operations must exist in a published version for that environment.
   - Grants expire (1–365 days).
   - The requester never decides their own grant.
3. **Service credentials and tokens.** A deployed application gets its own `client_id`/secret.
   - The secret is shown once and stored as sha256.
   - The application exchanges it at `POST /v1/service-tokens` (client-credentials, JSON body) for a 5-minute ES256 JWT.
     - `aud`: `interface:<id>`.
     - `scope`: the requested scopes intersected with the granted operations.
     - Signing key: referenced as `env:` (SEC-003).
   - The JWKS is served at `/.well-known/aicos-service-jwks.json`.
   - Lookup runs through the flag-gated definer `auth.service_grants` (ADR-0025 pattern). It sees only non-revoked credentials and approved, unexpired grants. Revocation therefore takes effect on the next exchange.
   - Agent and human credentials are never used.
4. **Change gate.** Publishing a version that the diff rules (`aicos-openapi-diff@1`) classify as
   `breaking` or `unknown` against the latest version requires an approved change proposal.
   - The proposal's candidate digest must equal the published contract's digest.
   - The proposer cannot approve.
   - Proposals list only _registered_ consumers and always carry the coverage note. They never claim that a change is "safe".
   - Migration tasks are created in each known consumer's owning project.
5. **Capability requests.** These follow a DB-guarded state machine (PRD §10B.1).
   - The provider team comes from the provider application's `owning_project_id` and is never taken from the request.
   - Provider decisions (`reuse.decide` = owner/admin) are refused to the requester (CAP-010), even when the requester is an admin.
   - Delivery requires a published provider version in the target environment plus provider evidence. Only delivery unblocks the consumer's tasks.
   - Only a passing consumer verification closes the request, and the person who recorded the delivery cannot record it. A failing verification keeps it open.
   - A newer contract version invalidates in-flight consumer verification.
   - Escalation is recorded and changes nothing automatically.
6. **Repository ownership.** A task may target a repository only if the task's project owns the repository's application (CAP-006). The error message points to capability requests.

## Alternatives considered

- **Keycloak service accounts per application.** These would move grant semantics into the IdP, and the grant must stay the authority. This remains possible behind the same token endpoint.
- **Gating every version change.** Too noisy. Compatible and potentially-breaking changes still list their findings when a proposal is made, but they do not block.

## Consequences

- The dev environment needs `SERVICE_TOKEN_SIGNING_KEY` (PKCS#8 P-256 PEM). Without it, token issuance returns `not_ready`, and the other reuse features keep working.
- The create routes (access requests, change proposals, capability requests) honour `Idempotency-Key`. Credential issuance deliberately does not, because a replay would have to store the one-time secret.

## Verification

- `tests/integration/reuse.api.test.ts`: 15 cases, including tokens verified against the served JWKS, revocation, the gate, the requester and proposer restrictions, and cross-tenant 404s.
- `packages/application-catalog/src/diff.test.ts`
- `tests/migrations` (0007 constraints)
