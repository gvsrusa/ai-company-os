# ADR-0002: Modular monolith control plane

- **Status:** Accepted (SAD §21)
- **Date:** 2026-11-16
- **Owner:** Founder (approver) / Lead engineer (author)
- **Requirements:** PRD §15.1, SAD §3

## Context

Six bounded contexts with a small team; distributed failure modes would dominate early.

## Decision

One NestJS API process with module-per-context; workers deploy separately from M3. Modules talk via services and outbox events, never each other's tables.

## Alternatives considered

Microservices from day one.

## Trade-offs and costs

Requires enforced package/module boundaries (ESLint rules, tests/boundaries).

## Verification

`tests/boundaries/imports.test.ts`, lint gate.

## Re-evaluation trigger

A module needs independent scaling or release cadence, measured.
