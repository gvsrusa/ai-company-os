# ADR-0013: Local Docker Compose first

- **Status:** Accepted for M1
- **Date:** 2026-11-16
- **Owner:** Founder (approver) / Lead engineer (author)
- **Requirements:** NFR-007, SAD §4.1

## Context

M1 must start reproducibly on a laptop.

## Decision

`infrastructure/compose/dev.yml` runs Postgres and Keycloak with pinned images. API and web run on the host in development; containers images come later.

## Alternatives considered

Kubernetes/Helm from the first commit.

## Trade-offs and costs

No HA; production packaging deferred.

## Verification

`pnpm infra:up` + `pnpm verify`.

## Re-evaluation trigger

First supported single-host production install.
