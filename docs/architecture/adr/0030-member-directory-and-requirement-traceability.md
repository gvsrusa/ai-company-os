# ADR-0030: Member directory through a flag-gated definer function; requirement trace derived on read

- **Status:** Accepted
- **Date:** 2026-11-17
- **Requirements:** ORG-001, WORK-001, WORK-002, WORK-004; SAD §5.3, §7, §9.1

## Context

People pickers (reviewer, department manager, objective owner) need the names of the tenant's
members. `app_runtime` has no grant on the global `users` table (ADR-0020), so until now the UI
offered "me" or a typed member id and showed everyone else as a short id.

WORK-004 adds project requirements and asks whether each one is backed by accepted, evidenced
work. WORK-001 adds a project dashboard and a merged project timeline. Both must come from the
authoritative tables, never from estimates or cached copies.

## Decisions

1. **`auth.tenant_members()` is the only runtime path to other users' names.**
   - It is `SECURITY DEFINER`, owned by `aicos_owner`, with `search_path = pg_catalog, pg_temp`,
     and executable only by `app_runtime`.
   - It returns nothing unless the caller is an active member of `app.tenant_id`
     (`auth.is_active_member()`), so a mis-set tenant id discloses nothing.
   - It returns `user_id, display_name, role, state` for that tenant's memberships only. No issuer,
     subject or other tenants.
   - The owner reads the memberships through a policy gated on `app.definer = 'directory'` and the
     current tenant (the ADR-0025 pattern). The function sets the flag after the membership check
     and clears it after `RETURN QUERY` has materialized the rows. An error aborts the transaction,
     which discards the flag with it.
   - `GET /v1/tenants/:tenantId/members` (`tenant.read`) exposes it. The tenant guard answers 404
     for non-members and other tenants.
2. **Requirement keys are assigned by the database.** A `BEFORE INSERT` trigger takes a
   per-project advisory lock and sets `seq = max + 1` and `key = 'REQ-' || seq`. Whatever a writer
   supplies is ignored, and a CHECK ties the key to the sequence.
3. **Requirement status rules live in the database as well as the API.**
   - The allowed moves are draft → agreed → superseded, and draft → superseded.
   - An agreed statement is frozen; it is changed by superseding it.
   - A superseded requirement is closed.
4. **Trace links are polymorphic and checked by a trigger.** `requirement_links.subject_type`
   (task, design_brief, pull_request, evidence, interface_version) points at different tables, so a
   foreign key is impossible. A `BEFORE INSERT` trigger requires the subject to exist in the same
   tenant and company. The API checks first and answers 404, so nothing outside the company is
   disclosed.
5. **Verification is derived on read, never stored.**
   - A requirement is `verified` when a linked task is `accepted` and has evidence on the task or one
     of its runs. This is the same rule as the task outcome's `evidenceCount`.
   - The dashboard and timeline are likewise computed per request from tasks, dependencies, runs,
     run events, pull requests, design reviews and capability decisions.
6. **Withdrawn work no longer blocks.** A dependency in state `cancelled` no longer holds back its
   dependent, both for the `ready` and run gates and for `unblockedDependents`. A `failed`
   dependency still blocks, because it may be retried.
7. **Members cannot name themselves reviewer.** Only owners and admins may do so, when creating or
   editing a task. This is separation of duties: the reviewer alone accepts the task.

## Alternatives considered

- **Grant `app_runtime` SELECT on `users`.** This is a cross-tenant read of every identity, and
  ADR-0020 rejects it.
- **Copy display names into `memberships`.** The copies would go stale and need another write
  path. Rejected.
- **Store a `verified` flag on requirements.** It would drift whenever a task is reopened or
  evidence is added. Rejected.

## Verification

- `tests/migrations/traceability.test.ts`:
  - REQ-n assignment and forged keys;
  - status rules;
  - same-company link subjects;
  - column privileges;
  - the directory for members, non-members, other tenants and suspended members, and that the
    flag is cleared.
- `tests/integration/dashboard.api.test.ts`:
  - dashboard and timeline from real runs;
  - requirement trace;
  - cross-tenant 404s.
- `tests/integration/work.api.test.ts`:
  - withdrawn and failed dependencies;
  - self-review;
  - task If-Match;
  - the member directory API.

## Re-evaluation trigger

Large projects, where on-read aggregation of the dashboard or timeline becomes slow. At that point,
move to outbox-fed read models (ADR-0027).
