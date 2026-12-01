# ADR-0206: Graders and advisers sharing one review pool

- **Status:** Accepted
- **Date:** 2026-12-01
- **Amends:** ADR-0197, ADR-0201
- **Source:** tasks/todo.md 4a (fan-out, tree-wide limits), R6 (budget race)

## Decision

1. A mandate may name up to three graders or advisers besides the primary reviewer
   (`run_mandate_recipients`, migration 0189), each with the share of the review pool it asks
   for. They are part of the approved terms (written with the mandate, immutable) and the
   approval text lists them; if their requests reach the pool, it says that later starters may be
   refused.
2. A published parent gets one handoff per recipient (unique per parent and recipient). The
   primary reviewer is started first and asks for the pool minus the graders' requests (at least
   one micro-dollar). Each child reserves its whole requested share only if that much is still
   free, under a lock on the mandate row, so two children competing for the last allowance cannot
   both reserve it; the loser is refused with "review budget exhausted". Reservations never exceed
   the pool. Each child's cost limit is its reservation.
3. Every recipient is a read-only review run (ADR-0197): it cannot widen scope, delegate further
   or write. One live review per reviewer per run (index replaced).

## Not yet

A service-owned standing agent with an accountable owner, and individually delegated connector
credentials (R8).
