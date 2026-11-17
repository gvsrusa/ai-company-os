# ADR-0021: Create packages only when they hold code

- **Status:** Proposed default
- **Date:** 2026-11-16
- **Owner:** Founder (approver) / Lead engineer (author)
- **Requirements:** SAD §17

## Context

SAD lists ten packages; empty packages are placeholders, which the engineering rules forbid.

## Decision

M1 creates domain, contracts, database, authz. Request correlation/logging lives in apps/api; UI primitives live in apps/web until a second consumer exists. Reserved packages appear with their milestone.

## Alternatives considered

Scaffold every SAD package now.

## Trade-offs and costs

Later extraction refactor when a second consumer appears.

## Verification

Package list in README matches the repository.

## Re-evaluation trigger

A second app needs the same code.
