# ADR-0001: Application-level enterprise OS

- **Status:** Accepted (from SAD §21; founder sign-off pending)
- **Date:** 2026-11-16
- **Owner:** Founder (approver) / Lead engineer (author)
- **Requirements:** PRD §1, SAD §1

## Context

The product coordinates companies, work and software assets; it does not manage hardware or processes.

## Decision

Build an application-level control plane. No kernel, Linux distribution or per-agent OS process.

## Alternatives considered

Linux fork; one container per AI employee.

## Trade-offs and costs

Portability and product focus; no low-level resource isolation beyond containers/sandboxes.

## Verification

No OS-level code exists in the repository.

## Re-evaluation trigger

A requirement that cannot be met without kernel-level control.
