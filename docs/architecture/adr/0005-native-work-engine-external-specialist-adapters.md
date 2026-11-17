# ADR-0005: Native work engine, external specialist adapters

- **Status:** Accepted (SAD §21)
- **Date:** 2026-11-16
- **Owner:** Founder (approver) / Lead engineer (author)
- **Requirements:** PRD §3, §13

## Context

Jira/ServiceNow/Artifactory are mature systems of record.

## Decision

Company OS owns companies, projects, tasks and approvals natively; external systems are integrated via adapters (M4+).

## Alternatives considered

Clone specialist tools.

## Trade-offs and costs

Sync/conflict rules later (WORK-003).

## Verification

M1 has no adapter code; native records only.

## Re-evaluation trigger

Customer demand for tracker-of-record mode.
