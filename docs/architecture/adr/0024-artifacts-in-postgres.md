# ADR-0024: Evidence artifacts stored in PostgreSQL (≤5 MB, content-addressed)

- **Status:** Proposed default (M4)
- **Date:** 2026-11-17
- **Requirements:** DES-003 (screenshots), LIF-003/WORK-004 (evidence), SAD ADR-008 (object store)

## Context

M4 produces small binary and text evidence: viewport screenshots, sandbox test logs, file contents
written by agents (needed to rebuild a lost working copy), and prototype HTML. SAD ADR-008
recommends an S3-compatible store.

## Decision

Store artifacts in `artifacts` (`bytea`, max 5 MB, `sha256:` digest, immutable trigger). Apply the same
tenant RLS as every other table. The worker can read and write only its own run's artifacts.
The API serves artifacts only as `image/png` or `text/plain`, with `CSP: sandbox` and `nosniff`.
HTML is therefore never rendered from the API origin.

## Alternatives considered

MinIO/S3 now: adds a service, signed URLs and a second authorization surface for kilobyte-sized
evidence.

## Trade-offs and costs

Database size grows with screenshots (~100–300 KB each). Backups include evidence (good for the
restore drill, heavier dumps).

## Verification

`tests/integration/engineering.api.test.ts` covers screenshot content type and HTML served as text.
`tests/integration/coding-loop.live.test.ts` covers test-log evidence.

## Re-evaluation trigger

Artifacts above 5 MB (videos, build outputs), or total artifact volume above ~10 GB per tenant.
