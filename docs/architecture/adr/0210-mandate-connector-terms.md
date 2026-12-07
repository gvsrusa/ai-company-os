# ADR-0210: A mandate's consent covers the connectors the implementer held at approval

- **Status:** Accepted
- **Date:** 2026-12-01
- **Amends:** ADR-0201, ADR-0205
- **Source:** tasks/todo.md R6 ("one broadened connector operation requires new consent")

## Context

A mandate (ADR-0201) names the task, implementer, reviewer, operations, budget and expiry. It did
not name connectors, so an owner who later granted the implementer a new connector (`http:*`,
`mcp:*`) silently broadened what an already-approved mandate let the agent do, including on its
follow-up run (ADR-0208). Expiry-only renewal (ADR-0205) would carry that broadening forward.

## Decision

1. Migration 0195 adds `run_mandates.connector_tools`, copied from the implementer's current
   connector grants by a `BEFORE INSERT` trigger. The request cannot set it. The preview lists the
   connectors in plain words.
2. `connector_tools` joins the immutable terms in `run_mandate_guard()`, so a renewal cannot change it.
3. Starting a mandated or follow-up run refuses with `mandate_change_requires_consent` (409) when the
   implementer now holds a connector grant the mandate does not list. Nothing is started. A new
   mandate covers the new grant.
4. Removing a grant needs no consent: the run snapshot, broker and fence already intersect with
   current grants (ADR-0207).
5. Mandates approved before 0195 have `NULL` and are not checked. They expire within 31 days.

## Consequences

- Test: `tests/integration/run-mandate.api.test.ts`, the "connector granted after approval" case.
- Connector _scope_ (destination, path, method) is fixed per connection (ADR-0207). Any wider scope
  is therefore a new grant, and this check covers it.
