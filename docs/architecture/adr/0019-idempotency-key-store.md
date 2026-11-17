# ADR-0019: Idempotency key store

- **Status:** Proposed default
- **Date:** 2026-11-16
- **Owner:** Founder (approver) / Lead engineer (author)
- **Requirements:** SAD §8.3, M1-12

## Context

SAD requires idempotent creation but its M1 schema has no idempotency table.

## Decision

Table `idempotency_keys(user_id, key, method, path, request_hash, status_code, response_body, created_at)`, PK (user_id, key), RLS `user_id = app.user_id`. Replay with same hash returns stored response; different hash → 422 `idempotency_key_reuse`. Header optional for M1 CRUD (web sends one per form render).

## Alternatives considered

Rely on unique slugs only (cannot distinguish retry from conflict).

## Trade-offs and costs

Extra write per create; retention cleanup job needed later (24h policy documented, not yet scheduled).

## Verification

`tests/integration/idempotency.test.ts`.

## Re-evaluation trigger

External side-effect APIs (M4) require mandatory keys.
