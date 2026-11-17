# ADR-0029: Organization and work invariants live in the database; migrations relax FORCE RLS only inside their own transaction

- **Status:** Accepted
- **Date:** 2026-11-17
- **Requirements:** ORG-002, ORG-003, WORK-002; SAD §7, §9.1, §13.2A.3

## Context

Migration 0009 adds department and agent hierarchies, objectives, generic task dependencies and
task provenance (reviewer, source, source reference). Several rules must hold whatever path writes
the row: the API, the capability-request workflow, the worker, or a future job.

- A department tree and an agent reporting line must stay acyclic.
- A retired agent stays retired.
- Objectives move `proposed → active → achieved | abandoned` (or `proposed → abandoned`) only.
- When a task names a reviewer, only that person may accept it.

Migration 0009 also adds composite foreign keys to existing tables and backfills `tasks.source` for
work created by earlier flows. The migration role `aicos_owner` is `NOBYPASSRLS` and every tenant
table has `FORCE ROW LEVEL SECURITY`, so the owner sees no rows. Foreign-key validation
(`ALTER TABLE … ADD CONSTRAINT … FOREIGN KEY`) then fails with "query would be affected by
row-level security", and an `UPDATE` backfill silently changes nothing.

## Decisions

1. **Invariants are enforced by triggers and constraints, and checked again by the API for clear
   errors.**
   - `department_acyclic` and `agent_reporting_acyclic` walk the parent chain with a recursive CTE.
     They take a per-company transaction advisory lock first, so two concurrent re-parentings cannot
     each add half of a cycle.
   - Migration 0009 replaces the `task_dependency_acyclic` trigger from 0007 so it takes the same
     per-company lock. The API runs the same recursive check first and answers a cycle with 409.
   - `agent_status_guard` makes `retired` terminal.
   - `objective_status_guard` allows only the listed status moves.
   - `task_reviewer_guard` refuses `→ accepted` when `reviewer_user_id` is set and differs from
     `auth.current_user_id()`. The caller identity is evaluated only on that path, so roles that
     never accept (the worker) never need it.
   - Managers, objective owners and reviewers reference `memberships (tenant_id, user_id)`, so they
     belong to the same tenant. The API additionally requires the membership to be `active`.
   - Parents, reporting lines, objective links and dependencies use composite
     `(tenant_id, company_id, …)` keys, so they cannot cross a company.
2. **The API maps trigger failures to stable problems.** A `check_violation` from a cycle or
   terminal-state trigger is answered 409. A foreign-key failure is 404: the referenced record is
   not visible in this company. The capability-request workflow skips its automatic acceptance of
   a provider task when a different person is the named reviewer.
3. **Dependencies gate work in the API, not in the state-machine trigger.**
   - `→ ready` (human) and run start (`→ running`) are refused with 409 naming the first
     unaccepted dependency.
   - The cross-team capability flow keeps its own blocked/ready handling (CAP-005). It moves tasks
     directly and is not gated a second time.
   - Accepting a task never moves its dependents. The transition response lists
     `unblockedDependents`, and a person moves them.
4. **Migrations that must see existing rows relax FORCE RLS for the owner inside the migration
   transaction.** Migration 0009 runs `ALTER TABLE … NO FORCE ROW LEVEL SECURITY` on exactly the
   tables it validates or backfills, and restores `FORCE` before it commits. Runtime roles are
   never affected: `ENABLE` stays on and their policies are unchanged. A migration test asserts
   that `relforcerowsecurity` is true again on every touched table.

## Consequences

- An invariant cannot be bypassed by a new code path that forgets the API check. The API checks
  give precise messages (which task blocks, which field is not a member).
- `NO FORCE` inside a migration is a reviewed, transactional exception. A failed migration rolls
  back the relaxation together with the DDL. Future migrations that backfill tenant data follow the
  same pattern and the same restore test.
- Users other than the caller are shown by short member id in the UI. A people directory that can
  show names needs its own privileged read (ADR-0020) and is outside this change.
