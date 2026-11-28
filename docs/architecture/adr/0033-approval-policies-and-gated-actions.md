# ADR-0033: Approval policies and gated high-risk actions; the first gated action is a pull request merge

- **Status:** Accepted (amends ADR-0027 decision 1)
- **Date:** 2026-11-17
- **Requirements:** ORG-005, OPS-003, NFR-002; SAD §9.2, §10, §12

## Context

ADR-0027 made the approval center a read model and deferred a generic `approvals` table until
the first action with no record of its own. Merging a pull request is that action: it changes a
system outside the platform, it is irreversible in practice, and agents must be able to ask for it
without being able to do it (NFR-002). Later tasks add more gated actions (`data.export`,
`deployment.promote`, `architecture.reuse`, `contract.retire_exception`, `change.implement`).

## Decisions

1. **Registry of actions in code.** `action` is open text in the database (`noun.verb`, CHECK).
   The platform accepts only actions in `APPROVAL_ACTIONS` (`@aicos/domain`), each with an entry
   in `APPROVAL_REGISTRY` (`apps/api/src/approvals/actions.ts`): the requester's target schema
   (strict Zod, `@aicos/contracts`), a resolver to the exact canonical target, the conservative
   default policy, a title, and the executor. Adding an action is one domain name, one registry
   entry and its executor. _Amended by ADR-0038:_ `deployment.promote` is registered,
   and its policy may list `gatedEnvironments` (production always included). _Amended by
   ADR-0039:_ `architecture.reuse` (only a reuse proposal's proposer raises it, so the proposer
   never approves it) and `contract.retire_exception` (target binds the version and the sorted
   unmigrated consumer ids) are registered.
2. **Policies per company and action** (`approval_policies`): `required_approvals` 1–3,
   `approver_role` (minimum of owner ≥ admin ≥ member; auditors never approve),
   `expires_after_hours` 1–720, `version`. Reads return the default when no row exists (1 admin,
   72 hours, version 0); nothing is written on read. `PUT` creates or updates with `If-Match`
   (`"0"` while the default applies) and needs `policy.manage`.
3. **Requests bind an exact target** (`approval_requests`): the canonical target as jsonb plus
   `target_digest` = sha256 of its canonical JSON (sorted keys). For `pull_request.merge` the
   target is the tracked pull request, repository, owner/repo, number, base branch and the **head
   SHA** last observed (a requester may pin the head they reviewed; a mismatch is 409). The
   request snapshots the policy (version, required approvals, approver role). Target, requester,
   reason and evidence are immutable (trigger); the status moves only along
   `pending → approved | rejected | expired | revoked`, `approved → executed | failed | expired |
revoked | pending` (policy changed). One open request per action and target (partial unique
   index). `revoked` is reserved; no route revokes yet.
4. **Decisions are append-only** (`approval_decisions`), one per person per policy version.
   Separation of duties, in the API and in a `BEFORE INSERT` trigger: a requester never decides
   their own request, and for an agent's request the person who started the run cannot decide it.
   (Amended by ADR-0050: an opt-in sole-approver exception while nobody else holds the role.)
   Approvals are counted as distinct people under the request's current policy version.
5. **Expiry** is checked when deciding and when executing; an expired request is closed
   (`expired`, audited) and the call answers 409.
6. **Policy changes force re-approval.** If the company's policy version differs from the
   request's, deciding first re-takes the snapshot; executing an approved request instead returns
   it to `pending` under the new version (audited) and answers 409. Earlier decisions stay in the
   history but no longer count.
7. **Execution re-checks everything immediately before the effect,** on the row locked
   `FOR UPDATE` for the whole attempt: executor role (policy approver role, or the human
   requester), status `approved`, not expired, policy version current, distinct approvals still
   sufficient, stored target matches its digest, then the executor re-reads the live target. For a
   merge: the PR head on GitHub must equal the approved head, then `PUT /pulls/:n/merge` with
   `sha` = that head (GitHub enforces it too). The row lock makes execution at-most-once (the
   request id is the idempotency key): a concurrent attempt waits and then sees `executed`, and
   any replay returns the recorded result. Outcomes:
   - success → `executed` with result and an `evidence_records` row (`approval_request` subject,
     `approval` type, digest, approvers, executor); the PR row is marked merged and
     `needs_refresh` so the next refresh records the merge time and stales knowledge (KNW-010);
   - changed head, closed PR, digest mismatch, GitHub 405/409 or another permanent refusal →
     `failed` with the error (secrets redacted), 409; a new request is needed;
   - transient provider error (5xx, rate limit) → 503, the request stays `approved`;
   - missing or inactive connection or credential → 409, the request stays `approved`.
     If GitHub already reports the PR merged at exactly the approved head (for example a lost
     response), the request is recorded `executed` with `alreadyMerged: true` and nothing is merged
     again.
8. **Agents ask, never act (NFR-002).** `TOOL_SPECS` carry a risk class (`read`, `sandboxed`,
   `high`). A `high` tool must name its approval action; the gateway (`authorizeToolCall`) refuses
   a high tool without one, and a unit test checks every high tool maps to a registered action
   with an executor. The model sees only name, description and parameters. The first high tool,
   `request_pull_request_merge`, inserts a pending request for an open PR of the run's task
   through a run-bound row policy (this run, its agent, its company, status pending) and returns
   "approval pending"; the run continues and completes normally. The worker cannot update,
   decide or execute requests and never calls the merge endpoint.
9. **Approval center** (`GET /v1/tenants/:id/approvals`) adds `gated_action` items: open,
   unexpired requests; `canDecide` means "may decide" for pending and "may execute" for approved.

10. **Hardening (review fix round 1, migration 0014).**
    - The policy snapshot (`policy_version`, `required_approvals`, `approver_role`), `created_at`
      and `expires_at` of every new request are derived by a `BEFORE INSERT` trigger from the
      company's current policy, or the in-code default mirrored in SQL (1, admin, 72 h, version
      0). Values sent by the inserting role (API or run-bound worker) are ignored.
    - The snapshot may change only to the current policy and back to `pending`; that re-baseline
      restarts the expiry (`least(now() + policy hours, created_at + 720 h)`). Otherwise the
      expiry may only move earlier. A CHECK caps `expires_at ≤ created_at + 720 hours`.
    - Decide and execute re-baseline whenever `(version, required_approvals, approver_role)`
      differs from the current policy, not only the version.
    - Execution counts only approvers who are still active members holding the approver role.
    - The executor looks up the pull request within the request's company.
    - The request row is locked `FOR UPDATE NOWAIT`: a concurrent decision or execution answers
      409 "in progress" instead of waiting.
    - The gateway fails closed: `authorizeToolCall` requires the tool catalog and refuses a tool
      without catalog metadata.
    - A lapsed open request no longer blocks a new one: the API closes it (audited) on create, and
      the worker may set only `status = 'expired'` on a lapsed open request, also audited. To do
      that it can read lapsed requests (pending, approved or expired past their expiry), including
      ones people raised: PostgreSQL checks the new row of an UPDATE with a WHERE clause against
      the SELECT policies too. Migration 0015 (ADR-0034) narrows both the read and the close to
      `pull_request.merge` requests for pull requests of the run's own task. `canonicalJson` drops undefined keys,
      like jsonb, so a digest survives storage.

## Alternatives considered

- **Per-action tables** (as ADR-0027 kept for proposals and grants): each new gated action would
  repeat the lifecycle, separation of duties and execution rules. The registry keeps one
  lifecycle and makes an action a target schema plus an executor.
- **A claim column instead of a row lock** during execution: survives long effects without
  holding a connection, but needs crash recovery for stale claims. Effects today are one provider
  call bounded by a 30 s timeout, so the lock is simpler and exactly as safe.
- **Seeding default policy rows** on company creation or on first read: writes on read hide when
  a company actually chose a policy; version 0 states "default" explicitly.

## Consequences

- Execution holds a pooled connection for the provider call (≤ 30 s).
- An expired-but-unclosed request is excluded from the approval center and closed by the next
  decision, execution, or a new request for the same target. A request the worker cannot see (a
  person's) still blocks a duplicate agent request; the tool says so.
- `revoked` exists in the lifecycle without a route; a requester-revoke endpoint is a follow-up.

## Known limitations

Parked by the coordinator in review fix round 1 (review minors 5 and 6) and accepted as known,
together with the limitations the implementation reported:

- Execution holds a pooled connection and the row lock during the provider call (≤ 30 s).
- `revoked` is reachable in the lifecycle but no route revokes a request.
- Policies are API-only (no web editor).
- The worker cannot name a person's open request for the same target (it reports "already
  open").
- After a merge the pull request row is only flagged `needs_refresh`; nothing refreshes it
  automatically.
- A policy change committed concurrently with an execution is not seen by that execution: the
  policy row is not read `FOR SHARE`, so the execution uses the policy it read (review minor 5).
- The `alreadyMerged` path (the pull request was merged outside the platform at the approved head
  and the request is recorded as executed) has no automated test (review minor 6).

## Verification

- `tests/migrations/approvals.test.ts`: constraints, lifecycle guard, one open request per
  target, separation of duties and append-only decisions in the database, runtime column grants,
  tenant isolation, run-bound worker insert.
- `tests/integration/approvals.api.test.ts`: policies, self-approval 403, wrong role 403, 428/412,
  two distinct approvers, re-approval after a policy change, rejection, expiry at decision and at
  execution, changed head and digest tampering block execution, provider refusal redacted,
  transient failure retryable, idempotent execution, approval center, cross-tenant 404, and the
  worker tool creating a pending request (never merging) whose run starter cannot approve it.
- `tests/integration/coding-loop.live.test.ts` (guarded by `GITHUB_TOKEN`, `AICOS_DEMO_REPO`):
  branch and PR through the adapter, approved by a second person, executed, merged on GitHub.
- `apps/api/src/approvals/actions.test.ts`, `packages/agent-runtime/src/runtime.test.ts`,
  `packages/integrations/src/integrations.test.ts`.
