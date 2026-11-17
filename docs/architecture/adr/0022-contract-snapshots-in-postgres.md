# ADR-0022: Contract snapshots stored in PostgreSQL (jsonb), content-addressed

- **Status:** Proposed default (M2)
- **Date:** 2026-11-17
- **Requirements:** LIF-004, PRD §21 "contract versions must be content-addressed", SAD §6.1/ADR-008

## Context

SAD ADR-008 puts binary artifacts in an S3-compatible store. Published API contracts are small
JSON documents that must be immutable, queryable (catalog search over operations) and joined
with tenant-scoped records under RLS.

## Decision

Store each published OpenAPI snapshot in `interface_versions.contract` (jsonb) with a
`sha256:` digest of canonical JSON, a derived `operations` list, and an immutable
`contract_snapshot` evidence record. Rows are immutable (trigger + no UPDATE/DELETE grant).
External `$ref`s are rejected so the snapshot is self-contained and validation never fetches URLs.

## Alternatives considered

Object storage with a pointer row (adds a service in M2 and splits authorization across two
systems); storing raw text (loses queryability).

## Trade-offs and costs

Request bodies up to 1 MB; database grows with contract history. Large binary evidence
(screenshots, logs) will still go to object storage when it first appears (M4).

## Verification

`tests/migrations/catalog.test.ts` (immutability, digest uniqueness),
`tests/integration/catalog.api.test.ts` (exact snapshot round-trip, external `$ref` rejection).

## Re-evaluation trigger

Contracts above ~1 MB, non-JSON formats (protobuf), or object storage introduced for evidence.
