# ADR-0004: Real OIDC provider (Keycloak locally)

- **Status:** Accepted for M1
- **Date:** 2026-11-16
- **Owner:** Founder (approver) / Lead engineer (author)
- **Requirements:** SAD §5.1, M1-04, M1-10

## Context

Custom password storage adds risk and diverges from enterprise SSO.

## Decision

Keycloak 26 realm `aicos` imported in Compose. API verifies RS256/ES256 JWTs against JWKS with exact issuer and audience `aicos-api`; maps (issuer, subject) to an internal user.

## Alternatives considered

Custom username/password; hosted IdP only.

## Trade-offs and costs

Local IdP adds startup time and a container. Hostname v2 with dynamic backchannel solves the issuer split between browser and containers.

## Verification

`apps/api/src/identity/jwt-verifier.test.ts`, `tests/security/auth.api.test.ts`, e2e login.

## Re-evaluation trigger

Managed IdP chosen for SaaS (PRD §25 open decision).
