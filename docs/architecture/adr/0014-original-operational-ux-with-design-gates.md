# ADR-0014: Original operational UX with design gates

- **Status:** Accepted; concept approval pending
- **Date:** 2026-11-16
- **Owner:** Founder (approver) / Lead engineer (author)
- **Requirements:** PRD §18, DES-*, NFR-006

## Context

Generic dashboards hide missing functionality.

## Decision

Purpose-designed screens from `docs/design/m1-concepts.md` (removed 2026-12-05; see git history); only real server data; axe checks in e2e.

## Alternatives considered

Template admin dashboard.

## Trade-offs and costs

Design time per screen.

## Verification

`tests/e2e/m1-journey.spec.ts` axe assertions and screenshots.

## Re-evaluation trigger

User research invalidates the chosen direction.
