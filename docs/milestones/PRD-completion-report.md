# PRD completion report

**Date:** 2026-11-17
**Branch:** `feat/m1-foundation`, commits `4b2ea22..HEAD`
**Plan:** `docs/superpowers/plans/2026-11-17-prd-completion.md`
**Gap analysis:** `docs/superpowers/plans/prd-gaps-2026-11-17.md`

**Status:** All 17 tasks (15 implementation tasks, the Task 16 documentation pass and the Task 17
LIF-011/RUN-007 follow-up) are complete, and each passed an independent review with every Critical
and Important finding fixed. A final whole-branch review found 3 Important and 4 Minor issues and
one stale report; all were fixed in one wave (see
[Final whole-branch review](#final-whole-branch-review)). Of the 99 PRD requirement rows, 86 are DONE, 11 are
DONE-WITH-LIMITS and 2 are BLOCKED-EXTERNAL: RUN-007 (proprietary model APIs, CLI harnesses) and
INT-008. (Updated 2026-11-18: RUN-012 moved to DONE-WITH-LIMITS when private pools moved to the
HTTPS job protocol, ADR-0046; its former release blocker is resolved.) The per-row evidence is in
`docs/product/traceability.md`. The release is still blocked by the items under
[Release blockers](#release-blockers).

## Delivered per task

Each task was built test-first by an implementer, then reviewed against the PRD, SAD and global
constraints. The fix rounds are separate commits.

| Task | Scope (PRD)                                                                                                                         | Commits                                                         | Migrations | ADR        |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | ---------- | ---------- |
| 1    | Org hierarchy, objectives, task dependencies, provenance (ORG-002, ORG-003, WORK-002)                                               | `d648b69`; `9173f2a` (prettier ignore for the SDD scratch area) | 0009       | 0029       |
| 2    | Project dashboard, timeline, requirement traceability, member directory (WORK-001, WORK-004)                                        | `20dfe3b`, fix `5177193`                                        | 0010       | 0030       |
| 3    | Knowledge store with provenance, freshness and kinds (KNW-001/002/003/008/009)                                                      | `828dfd5`                                                       | 0011       | 0031       |
| 4    | Asset relations, automatic ingestion, invalidation, traversal (KNW-004/005/007/010, LIF-011 lineage)                                | `f08f309`, fix `06164e9`                                        | 0012       | 0032       |
| 5    | Approval policies and gated actions; PR merge first (ORG-005, OPS-003, NFR-002)                                                     | `32d8d7f`, fix `9e98632`                                        | 0013, 0014 | 0033       |
| 6    | Model routing, cost budgets, OpenAI-compatible endpoints, run authorization context (RUN-003/007/008/009/010/011, NFR-010, OPS-002) | `1115c4e`, fix `45ef1e9`                                        | 0015       | 0034       |
| 7    | Private outbound-only worker pools (RUN-012)                                                                                        | `03302d1`, fixes `df31400`, `af8de35`, `11c3ffa`                | 0016       | 0035       |
| 8    | Integration kinds, SSRF guard, MCP/REST tools, read-only DB export, event relay, service principal (INT-001/005/007/012)            | `7ca448b`, fixes `64cf04a`, `ce40784`                           | 0017       | 0036       |
| 9    | Scheduled reconciliation as the service principal, drift findings, local git adapter (INT-003, INT-011, LIF-010, NFR-014)           | `e9ee00d`, fix `ba9b00c`                                        | 0018       | 0037       |
| 10   | Builds, artifacts, deployments, approval-gated production promotion, deployed-revision trace (LIF-009, OPS-003, KNW-004)            | `f2d0c12`, fix `3837f3f`                                        | 0019       | 0038       |
| 11   | Capability portfolio: duplicates, consolidation, scheduling, reuse proposals, deprecation, migration plans (CAP-012..015, LIF-008)  | `ad65987`, fix `dfd6039`                                        | 0020, 0021 | 0039       |
| 12   | Design systems, designer roles, implemented-UI review with deviation tracking (DES-002/005/006/008)                                 | `7b7a0f8`, fix `e73023d`                                        | 0022, 0023 | 0040       |
| 13   | Signals intake, remediation change records, service ownership, attestations (OPS-004/005/006)                                       | `2eb0e62`, fix `557c294`                                        | 0024, 0025 | 0041       |
| 14   | Versioned blueprints, GitHub Issues tracker sync, neutral integration interfaces (ORG-006, WORK-003, INT-006, INT-008)              | `4abba4f`, fix `45d6399`                                        | 0026       | 0042       |
| 15   | Metrics and SLO, end-to-end correlation, accessibility audit, RPO/RTO, performance refresh (NFR-003/005/006/008/009/011)            | `a406c08`                                                       | 0027       | 0043       |
| 16   | Traceability, this report, SAD §26 rows, ADR index, threat model T33–T50                                                            | `fa89360`                                                       | —          | —          |
| 17   | Event contract protocols, event diff, environment graphs, change simulation (LIF-011); RUN-007 CLI-harness ADR                      | `4890365`, fixes `56139fd`, `70c3f86`                           | 0028       | 0044, 0045 |

### What each task delivered

1. **Organization and work.**
   - Department hierarchy with managers, agent reporting lines and status rules.
   - Objectives linked to projects.
   - Task reviewer, source and source reference, and a derived task outcome.
   - Task dependencies with acyclic triggers under per-company advisory locks. A dependency
     blocks `→ ready` and run start until it is accepted.
   - A named reviewer is the only person who can accept, enforced by the API and a trigger.
2. **Project insight.**
   - Project dashboard (counts, blockers with their owners, pending reviews).
   - Cursor-paginated timeline.
   - Requirements with database-assigned keys, polymorphic trace links and verification
     derived on read.
   - Tenant member directory through a flag-gated definer.
3. **Knowledge store.**
   - Versioned items with kinds (fact, decision, summary, inference) whose authority rules are
     CHECK constraints.
   - Provenance (source URI and revision, capture time, validity), classification and
     restricted visibility in the row policy.
   - PostgreSQL full-text search; the agent tool reads through the run-bound role.
4. **Knowledge graph.**
   - `asset_relations` derived from the catalog, plus person-declared lineage.
   - Impact traversal and indirect consumers.
   - Automatic ingestion on task acceptance and contract publication, behind a savepoint, with
     failures recorded.
   - Time-guarded stale marking against the default-branch head.
5. **Approvals.**
   - Per-company approval policies and requests that bind an exact target.
   - Append-only decisions, expiry, and re-approval after a policy change.
   - Execution re-checks everything on a locked row.
   - Agents can only ask. The first gated action is a pull-request merge, tested live.
6. **Runtime routing.**
   - Ordered model routes, with fallback only on provider unavailability, only within policy and
     never silent.
   - `observed` routing from per-company call statistics.
   - Micro-dollar cost budgets and an OpenAI-compatible adapter.
   - An authorization context and adapter version recorded on every run, with cost shown next
     to tokens.
7. **Private worker pools.**
   - Company-scoped pools on their own Temporal queue, with token heartbeats and an offline
     detector.
   - A pool-only worker entry point; results are re-validated with Zod.
   - Temporal TLS/mTLS and the `WORKER_POOLS_ENABLED` flag.
   - (2026-11-18: the pool transport moved from Temporal queues to the HTTPS job protocol of
     ADR-0046.)
8. **Integration hub.**
   - A per-tenant service principal.
   - HTTP, MCP and PostgreSQL connection kinds behind an SSRF guard.
   - Scoped REST and MCP tools for agents, with approval-gated writes (`http.write`,
     `mcp.call`).
   - A read-only database connector with byte bounds; approved exports (`data.export`).
   - A signed outbox relay with event subscriptions and a per-attempt delivery log.
9. **Reconciliation.**
   - Scheduled reconciliation per company as the service principal (claim, lease, renewal).
   - Drift findings for API specs, stale dependencies, consumers missing a version, and stale
     repositories. Acknowledgements are scoped to one episode.
   - Forward-only application lifecycle.
   - `LocalGitRepositoryService` as the second repository adapter.
   - Stale-metadata benchmark: 10 of 10 detected, 0 false positives.
10. **Releases.**
    - Builds (reported, or synced from GitHub Actions), artifacts and deployments, with a
      database state machine.
    - Production promotion gated by `deployment.promote`, idempotent on retry.
    - GitHub Deployments outcomes taken from GitHub only.
    - An abandon route, live-only rollback, and a deployed-revision trace with labelled evidence.
11. **Capability portfolio.**
    - `pg_trgm` duplicate detection.
    - Same-environment consolidation that keeps grants and acceptance separate, and releases
      followers when the primary is cancelled.
    - Append-only scheduling decisions and a provider queue.
    - Reuse candidates and proposals (`architecture.reuse`).
    - Multi-stage deprecation and retirement (`contract.retire_exception`) and consumer
      migration plans that create linked tasks.
12. **Design.**
    - Creative-director and product-designer roles.
    - Versioned design systems with a strict token grammar, adopted per project.
    - Implemented-UI review with PNG deviation scores and re-review above a threshold.
    - The acceptance gate in the database, with rejections bound to the PR head.
13. **Operations.**
    - Signals (incident, alert, vulnerability, test failure) from members, signed webhooks and
      paginated Dependabot reads. Above the threshold they become tasks.
    - Change records with mandatory rollback and verification plans and `change.implement`
      approval. An incident closes only through a verified change record.
    - On-call ownership, 90-day policy attestations and reliability metrics.
14. **Blueprints and trackers.**
    - Versioned company blueprints with dry-run planning and idempotent apply by template key.
      Policies are never silently weakened.
    - GitHub Issues sync with conflict detection and explicit policies; the platform owns
      acceptance.
    - INT-008 recorded as blocked, with the neutral interfaces that would admit it.
15. **Operational NFRs.**
    - Prometheus metrics on the management port only.
    - Heartbeats for platform loops.
    - SLO with burn-rate and `absent()` alerts.
    - A correlation id carried from the request through the run, the approval request and the
      execution evidence, tested end to end.
    - Accessibility audit: 17 pages plus keyboard-only journeys, and title and reflow fixes.
    - Measured restore drill with RPO/RTO per tier; refreshed performance smoke (p95 ≤ 29.1 ms).
    - A PR-publication idempotency test.
16. **Lineage protocols and change simulation (LIF-011), RUN-007 harness ADR.**
    - `interfaces.protocol` admits `asyncapi` (2.0–2.6, 3.0, JSON only) and `json_schema_event`
      (Draft 2020-12) beside `openapi`; the protocol is immutable (migration 0028 trigger, no
      runtime UPDATE, strict PATCH).
    - Strict-Zod validation with no external or dangling `$ref`; operations `SEND`/`RECEIVE
<channel>` and `EVENT <name>` flow through grants, service-token scopes and the release
      gate unchanged.
    - `aicos-event-diff@1`: consumer-perspective evolution rules for SEND and RECEIVE, bounded by
      a comparison budget, a depth cap and a findings cap.
    - `?environment=` on the asset graph filters `consumes` and `deployed_as` relations;
      proposals and simulations group consumers per environment.
    - `POST /v1/interfaces/:id/change-simulations` runs in a READ ONLY transaction and returns the
      diff, direct and indirect consumers, affected grants and capability requests.
    - ADR-0045 records third-party CLI harnesses (RUN-007) as BLOCKED-EXTERNAL with the extension
      points and unblocking criteria; no fake adapter.

## Review findings fixed

Every Critical and Important finding was fixed in a fix round and re-reviewed. The
security-relevant ones:

| Task | Severity             | Finding                                                                                                                                                                                         | Fix                                                                                                                                                                                                                     |
| ---- | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 5    | Important            | **Approval snapshot forgery:** a worker or API insert could carry a weaker policy snapshot (fewer approvers, lower role) and an unbounded expiry                                                | Migration 0014: a `BEFORE INSERT` trigger derives snapshot, `created_at` and `expires_at` in the database (720 h cap). Re-baseline on drift. Only active approvers who meet the role count. Executor filters by company |
| 6    | Important            | **Redirect SSRF:** the OpenAI-compatible adapter followed redirects to arbitrary hosts                                                                                                          | `redirect: 'manual'`, and any 3xx is a permanent error (never a fallback). Loopback endpoints gated by `ALLOW_LOOPBACK_MODEL_ENDPOINTS` (false in production)                                                           |
| 6    | Important            | Malformed tool arguments coerced into calls; missing usage billed as zero on priced routes; fabricated `maxCostMicros` backfill                                                                 | `TOOL_REJECTED` with the reason; a permanent `ModelError` for missing usage on priced routes; the backfill removed from 0015                                                                                            |
| 6–8  | (constraint)         | **Tenant-controlled secret references** on the new credential holders (model endpoints, connections, event subscriptions)                                                                       | Every new secret ref is restricted to the tenant namespace or the operator-shared list (ADR-0028), checked at creation and at resolution. Pool secrets come from the pool's own environment only                        |
| 7    | Important (3 rounds) | Shared Temporal: a pool could poll or complete the platform queue (all tenants); pools defaulted on when `NODE_ENV` was unset; heartbeat limiter bypassed by varying fake tokens                | Temporal TLS/mTLS; `WORKER_POOLS_ENABLED` on only for `development`/`test`; IP bucket first, per-pool bucket only after a match; production stays off (release blocker)                                                 |
| 8    | **Critical**         | **REST path-glob bypass** through backslashes and control characters                                                                                                                            | Only RFC 3986 path characters; encoded separators and dot segments refused; the parser's path must equal the checked path                                                                                               |
| 8    | Important            | Path-glob bypass through `;` matrix parameters (`..;/`); unbounded PostgreSQL result bytes                                                                                                      | `;` and `%3b` refused; `%` only as `%XX`; server-side byte bound per query and export; file-access and writer roles refused                                                                                             |
| 9    | Important            | A resolved drift finding suppressed every recurrence; application lifecycle PATCH unconstrained                                                                                                 | Acknowledgements lapse per episode; forward-only lifecycle in the API and a trigger                                                                                                                                     |
| 10   | Important            | **Member-forged deployment success** via `/report` (also posted to GitHub); stuck `in_progress` deployments locked out promotion                                                                | `report` only for platform-only deployments, success on production only by an owner/admin who did not request it; DB guard on outcome source; `abandon` route                                                           |
| 11   | Important            | Consolidation across environments; orphaned followers on primary cancel; scheduling/consolidating actors could verify (SoD)                                                                     | Same-environment only; followers released with a decision; those actors treated as provider-side for verification                                                                                                       |
| 12   | Important            | **Design-gate bypass** through the capability auto-accept; a rejected deviation cleared by resubmitting the same head                                                                           | Migration 0023 puts the gate in a trigger; capability delivery holds the provider task (`provider_task_held`); rejections bound to `head_sha`                                                                           |
| 13   | Important            | **Dependabot false closures:** a single-page read closed alerts that were still open                                                                                                            | Paginated reads limited to the API origin, page cap, outcome `partial` that skips the close pass (0025)                                                                                                                 |
| 14   | Important            | Blueprint apply silently weakened default policies                                                                                                                                              | Weaker items planned as `weakens`; applied only with `allowWeakerPolicies` and audited                                                                                                                                  |
| 14   | Important            | **`untrusted()` tag escape:** a literal `</tool_result>` in untrusted data closed the wrapper (pre-existing, newly reachable through issue bodies)                                              | Data serialized with `<`, `>`, `&` escaped. Task 15 also sanitized the tool name                                                                                                                                        |
| 17   | **Critical**         | **Event-diff exponential CPU:** a candidate contract with shared or nested `$ref`s made the event and OpenAPI diffs re-compare the same subtrees exponentially (reviewer probes did not finish) | Each (mode, baseline node, candidate node) pair compared once per operation; 10,000-comparison budget (`analysis-budget-exceeded`, unknown); depth cap 32 reported (`analysis-depth-exceeded`)                          |
| 17   | **Critical**         | **Memo regression, false "compatible":** the round-1 memo returned "equal" for finished pairs, so changed `additionalProperties` and shared targets read as compatible                          | `sameResolved` memoises results by value (in-progress pairs assumed equal for cycles, provisional `true` kept only when the outermost pair holds); revisited structural pairs report `same-change-as`                   |
| 17   | Important            | **O(n²) enum and required comparisons** on large lists                                                                                                                                          | Set-based comparisons charged against the budget; lists over 5,000 values refused at validation; at most 1,000 findings returned (`findings-truncated`, verdict computed first)                                         |
| 17   | Important            | **500s on malformed untrusted contracts** (malformed `$ref` encodings, very deep nesting)                                                                                                       | `pointer()` catches `URIError`; iterative nesting check (64) before any recursive walk; `RangeError`/`URIError` become 400s; external `$dynamicRef`/`$recursiveRef` refused in OpenAPI too                              |

The other Important finding was not a security issue. In Task 4, stale marking ignored recency
and the default-branch head, and the refresh path was untested; both were fixed with tests. Task
2's review had no Critical or Important findings, and four of its Minors were fixed (pending-review
overcount, `blocked` semantics, the PR join, the `pull_request` link type). Task 15's review was clean apart from 6 Minor documentation nits;
Task 16 addressed three of them (below).

## Final whole-branch review

A review of the whole branch (`4b2ea22..70c3f86`) found the following; each was fixed with a test
in one wave after `70c3f86`.

| Severity  | Finding                                                                                                                                                                       | Fix                                                                                                                                                                                                                                                             |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Important | **Loopback model endpoints on when `NODE_ENV` was unset:** the domain default was `NODE_ENV !== 'production'`, and the API passed its schema default (`development`)          | Default on only for a raw `NODE_ENV` of exactly `development` or `test`; the API decides from the raw environment (`LOOPBACK_MODELS`), like `WORKER_POOLS_ENABLED`. Unit tests for unset/production/development/test on every deployment flag in API and worker |
| Important | **Tool error text reached the model unwrapped:** an MCP server's JSON-RPC error message (and HTTP, database and private-pool error reports) was sent as plain `Tool error: …` | Every tool error reaches the model as `untrusted('tool_error', {message})` (`toolError()` in `agent-runtime`), in the platform worker and for private-pool results. Integration tests assert the wrapping                                                       |
| Important | **Auditor-triggered writes:** `POST /v1/pull-requests/:id/refresh` required `run.read` but writes the pull request, evidence and stale knowledge marks                        | Requires `task.write` (members, owners, admins); auditor 403 test asserts the row is unchanged. A sweep of every controller found no other read-action route that mutates (`integration.query` writes only its audit record)                                    |
| Important | This report was stale (15 tasks, LIF-011 "not planned", no RUN-007 ADR, incomplete in-place migration list)                                                                   | Updated                                                                                                                                                                                                                                                         |
| Minor     | Capability delivery moved consumer tasks `blocked → ready` without checking their other dependencies                                                                          | A task with another open dependency stays blocked and a `consumer_task_held` decision (audited) names it; migration 0029 admits the kind                                                                                                                        |
| Minor     | `traceability.md` LIF-011 row had an unescaped `\|`, adding a column                                                                                                          | Escaped; a script checked that every markdown table under `docs/` has a uniform column count (one stray row in `docs/design/m1-concepts.md` fixed too)                                                                                                          |
| Minor     | `tracker_links_definer` (0026) was `FOR ALL` on the shared `webhook` definer value                                                                                            | Migration 0029 narrows it to SELECT and UPDATE; test that the webhook context cannot insert or delete and that flagging still works                                                                                                                             |
| Minor     | ADR-0040 did not say the design-roles PUT is last-write-wins                                                                                                                  | Noted in ADR-0040 (`member_roles` is unversioned)                                                                                                                                                                                                               |

## Release blockers

Each item stays open until it is resolved outside this branch:

1. ~~**Private worker pools in production**~~ — **resolved 2026-11-18** (completion phase 2,
   Task 1, ADR-0046): pools no longer connect to Temporal; they lease their own jobs over HTTPS
   with their token, confined to their pool by definer functions. `WORKER_POOLS_ENABLED` remains
   an operator switch (off by default in production), not a blocker.
2. **GitHub Actions billing on the demo repository:**
   - Workflow runs come back as `failure`, so live CI evidence on PRs and builds is not
     available.
   - Real deployments of the demo head are refused while status-check verification is on.
   - The platform records these honestly; it does not bypass CI.
3. **Human design and security sign-off:**
   - The design concepts (ADR-0014) are unsigned, and so is the security review, open since
     M1-20.
   - The accessibility audit has no human screen-reader session (K3 in
     `docs/design/a11y-audit.md`).
4. **VM sandbox for hostile code:** Docker is not a hostile multi-tenant boundary. Shared
   untrusted execution needs microVMs (threat model, accepted risks M3–M4).
5. **Platforms:** macOS arm64 is verified on the host; Linux arm64 and amd64 (emulated) are
   verified in containers for the unit, db and e2e suites (completion phase 2, Task 7). Windows
   is unverified.

## Known limits and parked minors

**Limits recorded in ADRs** (each is also in the notes column of `docs/product/traceability.md`):

- **Blocked externally:**
  - Proprietary model APIs (ADR-0034 decision 11) and third-party CLI harnesses (ADR-0045).
  - Trackers other than GitHub Issues, and the INT-008 systems (ADR-0042 §13).
- **LIF-011 (P2, DONE-WITH-LIMITS, ADR-0044):** contracts are JSON only (no YAML); AsyncAPI is a
  deliberate subset (2.0–2.6 and 3.0, JSON Schema payloads, no component-only channels); the
  environment filter covers `consumes` and `deployed_as` only (`derives_from` lineage has no
  environment); there is no lineage benchmark.
- **Row locks across provider calls:** gated-action execution (ADR-0033), promotion (ADR-0038)
  and the relay per event (ADR-0036) each hold a row lock while calling the provider, for at
  most 10–30 s.
- **Service principal reach:** it is an active member at the database level and can read its
  whole tenant under RLS. Its limits are code paths (ADR-0036). It cannot read restricted
  knowledge, so scheduled runs do not stale restricted items (ADR-0037).
- **Process placement and metrics:**
  - The reconciliation scheduler runs in the API process.
  - Metrics are per process and in memory.
  - Any `app_runtime` session can record a loop heartbeat (ADR-0043).
- **Missing UIs (resolved in completion phase 2, Task 6):** worker pools, secrets, blueprints,
  tracker links, approval-policy editing, knowledge edit and invalidate, the delivery log and
  ingest failures now have web pages. Remaining UI limits are listed in
  [Completion phase 2](#completion-phase-2).

- **Ingestion and source limits:**
  - Build ingestion is member-only; there is no service credential (ADR-0038 §4).
  - Signals from machines arrive through signed webhooks only (ADR-0041).
  - Closed signals never reopen.
- **Asset-graph limits:** there is no relation retirement path, and path enumeration in dense
  graphs is unbounded before de-duplication (ADR-0032 follow-ups).

**Parked minors from the reviews** (low impact; recorded here so they are not lost):

- **Task 1:**
  - No audit note when the capability auto-accept is skipped.
  - A narrow TOCTOU window between the API dependency check and the trigger backstop.
  - The dev database was hand-patched to the final 0009 function.
- **Task 2:**
  - The directory GUC owner policy follows the ADR-0025 pattern (owner role only, own tenant).
  - A requirement author may agree their own requirement (no SoD was asked for).
  - PR timeline rows are untested with live data.
- **Task 5** (ADR-0033 "Known limitations"):
  - A policy change racing an execution is not held with `FOR SHARE`.
  - The `alreadyMerged` path is untested.
- **Task 6:** an in-flight drain note for runs that span the deploy (ADR-0034).
- **Task 8:**
  - A `//` empty segment under a `**` glob.
  - The HTTP method is echoed unsanitized in one refusal message.
- **Task 13:** an alert reopened upstream is not re-recorded, because closed signals stay
  closed.
- **Task 14:**
  - Creating a link with `createIssue: true` can leave an orphaned GitHub issue if the final
    transaction fails. It is audited and closed on a best-effort basis.
  - Scheduled tracker sync is a follow-up.
- **Task 17:**
  - Findings truncation (1,000) can drop the `analysis-budget-exceeded` marker from the list;
    the verdict (computed before truncation) is still `unknown`.
  - In cyclic schemas a change reached at a second location is not always reported there.
  - The 5,000-value list limit also applies to `examples` arrays.
  - Two cyclic schemas that are equal can be reported as `unknown` rather than compatible.
- **Final whole-branch review** (left as is, by design or out of scope):
  - The private worker (`private-env.ts`) keeps `ALLOW_LOOPBACK_MODEL_ENDPOINTS` on by default:
    on the customer's own host, local model servers are the point (ADR-0035).
  - The web BFF's `OIDC_ALLOW_INSECURE_ISSUER` still keys on its schema `NODE_ENV` default; it
    predates this branch and `next build`/`next start` set `NODE_ENV=production`.
  - The narrowed `tracker_links` webhook definer policy (0029) still allows UPDATE of any
    column under the definer context; only `auth.flag_tracker_links` sets that context for
    tracker links.
- **Task 15:** 6 documentation nits. Task 16 fixed three:
  - the single-node RTO cell is marked "(target)" in `docs/runbooks/backup-restore.md`;
  - `docs/runbooks/slo.md` already uses `absent()` for never-succeeded relay and scheduler
    alerts (confirmed);
  - ADR-0043 now notes that `auth.record_heartbeat` is callable by `app_runtime` and guarded
    only by the component CHECK.

**Migrations edited in place before release:**

- 0010 (`pull_req` → `pull_request` link type).
- 0014 (comment-only, `1115c4e`: the worker's lapsed-request read and the default-policy sync
  test). No schema change; nothing to reset.
- 0015 (the fabricated `maxCostMicros` backfill removed).
- 0018 (`ba9b00c`, after `e9ee00d`: `acknowledgement_lapsed_at`, the per-episode open-finding
  index, the lapse branch of the guard trigger, and per-command runtime policies).
- 0019 (deployment outcome sources and the abandon transition).

They were edited rather than superseded because none had been released. **Any development
database that applied an early draft of 0010, 0015, 0018 or 0019 must be reset** (drop and
`pnpm db:migrate`). Later fixes use new migrations (0029 in the final review), never edits. The same applies to databases that ran the first drafts of 0009 or 0023
during development; those were hand-patched in the controller's dev database. Fresh databases
get the final migrations.

## Dependency audit exception

`GHSA-fc5q-39xc-vjpf` (picomatch ≤ 4.0.7, ReDoS, high) was published during the final verification run and has no patched release. It is reachable only through dev tooling (`@next/eslint-plugin-next`, `typescript-eslint`). `pnpm audit --prod` is clean. `scripts/verify.sh` now runs a strict production audit and a full audit that ignores only this advisory ID, with a dated note. Remove the exception when a fixed picomatch is released.

## Verification (clean clone)

Fresh `git clone` of commit `18c5a23` with `docker compose down -v`, so Postgres, Keycloak and Temporal started empty. `GITHUB_TOKEN` and `AICOS_DEMO_REPO=gvsrusa/aicos-demo-orders` were set, so the live GitHub, live coding-loop and real-model suites ran. `pnpm verify` exited 0.

| Step                                                                                          | Result                                           |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| Install (frozen lockfile), format, lint, package boundaries, build, typecheck                 | pass                                             |
| Unit tests                                                                                    | 42 files, 846 passed                             |
| Migrations, security, integration and contract tests (real PostgreSQL and Keycloak)           | 63 files, 679 passed, 6 skipped                  |
| Browser acceptance with axe, production builds, real worker, real local model, real GitHub PR | 11 passed (M4 journey 7.7 min)                   |
| Persistence across a Postgres restart                                                         | pass                                             |
| Database failure drill: API degrades to 503, then recovers without a restart                  | pass                                             |
| Backup and restore into a disposable database                                                 | pass (backup 0.7 s, restore 1.1 s, verify 0.3 s) |
| Dependency audit: production strict; full audit with one documented dev-only exception        | no known vulnerabilities                         |
| Secret scan (packed mirror, all history)                                                      | 75 commits, no leaks, no scan errors             |

The 6 skipped tests are the "service unreachable" variants. They run only when Ollama or GitHub is absent; their live counterparts ran.

## Completion phase 2

**Date:** 2026-11-18. **Branch:** `feat/m1-foundation`, commits `e588ada..HEAD`.
**Plan:** `docs/superpowers/plans/2026-11-18-completion-phase-2.md`.

Eight tasks. Tasks 1 to 7 were built by an implementer and independently reviewed; each review
finding that was Critical or Important was fixed in a fix round. Task 8 is this documentation
pass, the whole-branch review and the clean-clone verification. Totals after phase 2: 86 DONE,
11 DONE-WITH-LIMITS, 2 BLOCKED-EXTERNAL (before: 85, 11, 3).

| Task | Delivered                                                                                                                                                                                                                              | Commits                                                                                                                                | Migrations                   | ADR                                              |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- | ------------------------------------------------ |
| 1    | Private worker pools lease and answer jobs over HTTPS with the pool token; no Temporal, no database on the pool (RUN-012, DONE-WITH-LIMITS)                                                                                            | `803c8ec`                                                                                                                              | 0030                         | 0046 (supersedes 0035 transport)                 |
| 2    | Encrypted tenant secret store, `vault:` references, AES-256-GCM envelope, operator-CLI master-key rotation (INT-001, now DONE)                                                                                                         | `54ee260`, fix `59a244a`                                                                                                               | 0031, 0032                   | 0047                                             |
| 3    | Applications report their own builds and non-production deployments with build tokens (LIF-009)                                                                                                                                        | `edccb6c`                                                                                                                              | 0033                         | 0038 amended                                     |
| 4    | Review-aware routing: human accept / rework verdicts rank `observed` routes (RUN-009)                                                                                                                                                  | `c76c78f`                                                                                                                              | 0034                         | 0034 amended                                     |
| 5    | Parked follow-ups: scheduled tracker sync, recurring signals, owner-role guard, held dependents, path and truncation fixes, restricted-knowledge count, pool hardening and the carry-overs from Tasks 1 to 4                           | `541f7f0`, `024ed39`, `7566340`, `fca3a13`, `83ec6e7`, `4cb0844`, `dada0c1`, `f33cb5b`, `682c116`, `f154e22`, `eaad0da`, fix `0b8a0e3` | 0035, 0036, 0037, 0038, 0039 | 0034, 0037, 0038, 0041, 0042, 0046, 0047 amended |
| 6    | Administration pages for API-only features (pools, secrets, blueprints, agent and policy edit, knowledge edit, delivery log with dead-letter retry, triage, tracker, asset graph, requirement links); dead-letter redelivery in rounds | `55e44eb`, `af45264`, fix `5ac438e`                                                                                                    | 0040                         | 0048                                             |
| 7    | Linux verification script (container suites, pinned images, Docker-gated suites run); found and fixed a pool-contract RangeError on deeply nested tool arguments                                                                       | `c60b3e1`, `68c06ad`, fix `62383d0`                                                                                                    | —                            | —                                                |
| 8    | Traceability, this report, SAD §26, ADR index, ADR-0041 note, "an alert" message fix                                                                                                                                                   | this commit                                                                                                                            | —                            | —                                                |

### Test results as reported by the tasks

- Unit: 47 files, 918 passed.
- Database (migrations, security, integration, contract): 70 files, 737 passed, 16 skipped on the
  host (live GitHub and Ollama guards).
- End to end: 10 passed, 2 skipped (M3 and M4 journeys need Ollama, `GITHUB_TOKEN` and
  `AICOS_DEMO_REPO`).
- `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm build`: clean at Task 6.

### Linux verification (Task 7)

`scripts/verify-linux.sh --platform linux/arm64|linux/amd64 --suites unit,db|e2e` runs the suites
in containers on images pinned by digest, after a fresh frozen-lockfile install of a copy of git
HEAD.

| Suite | Linux arm64            | Linux amd64 (emulated) |
| ----- | ---------------------- | ---------------------- |
| unit  | 918 passed             | 918 passed             |
| db    | 737 passed, 16 skipped | 737 passed, 16 skipped |
| e2e   | 10 passed, 2 skipped   | 10 passed, 2 skipped   |

The per-test db skip list is identical on the host, arm64 and amd64. The script mounts the host
Docker socket so the nine Docker-gated tests run; it fails if any of them is skipped. The e2e skip
list was not diffed against the host. Lint, format, typecheck, the ops drills, the audit and the
secret scan run on the host only. **Windows is unverified.** Details:
`docs/runbooks/local-setup.md`, "Linux verification".

### Remaining release blockers and blocked-external items

- The former blocker "private pools need a Temporal authorizer and per-pool mTLS" was removed by
  ADR-0046. `WORKER_POOLS_ENABLED` stays an operator switch, off by default in production.
- Still open, outside this branch:
  - GitHub Actions billing on the demo repository (CI evidence and real deployments);
  - human design and security sign-off, and a human screen-reader session;
  - a VM sandbox (microVMs) for hostile code;
  - proprietary non-OpenAI-compatible model APIs and third-party CLI harnesses (RUN-007);
  - trackers other than GitHub Issues and the other INT-008 systems;
  - Windows verification;
  - the dev-only audit exception `GHSA-fc5q-39xc-vjpf` (see above).

### Limits recorded in phase 2

- Pools: at-least-once job execution; no audit or idempotency record on the job endpoints; the
  2-minute pickup and 60 s lease expiry are simulated in tests, not run in real time; no Docker
  socket in the compose pool profile (ADR-0046).
- Secrets: the store is off without a master key; rotation is an operator CLI run as
  `aicos_owner`, so it needs shell access to the database; secrets are not available to private
  pools (ADR-0047).
- Build tokens: a pipeline needs the deployment id and version (If-Match) from the step that
  promoted it; production outcomes stay with owners and admins (ADR-0038).
- Routing: fewer than 5 reviewed runs count as neutral; system-driven acceptance records no
  verdict (ADR-0034 decisions 12 to 14).
- Signals: a Dependabot signal that a person closed and that later closes and reopens upstream is
  not re-raised (ADR-0041).
- Web UI: model endpoint prices are entered in micro-dollars; the agent edit form has no worker
  pool assignment; requirement-link pickers cover pull requests and evidence reached through
  linked tasks and interface versions from the first 20 applications; tracker sync, conflict
  policy and resolve UI are not exercised end to end because e2e has no GitHub connection; the
  dead-letter retry e2e seeds its eight-attempt history with one SQL insert (real backoff takes
  hours). Parked Task 6 review minors: a second "Retry" click while a redelivery round is queued
  gets a harmless 409 (the deliveries API does not expose queued rounds); blueprint apply is not
  bound to the previewed plan digest (the API recomputes the plan and refuses conflicts); event
  redelivery `requested_by` has no foreign key (RLS pins it to the current user).

### Verification (clean clone, phase 2)

Fresh `git clone` of commit `258614e` with `docker compose down -v`, so Postgres, Keycloak and
Temporal started empty. `GITHUB_TOKEN`, `AICOS_DEMO_REPO=gvsrusa/aicos-demo-orders` and a local
Ollama (`qwen3:4b`) were available, so the live GitHub, coding-loop and real-model suites ran.
`pnpm verify` exited 0.

| Step                                                                                   | Result                                           |
| -------------------------------------------------------------------------------------- | ------------------------------------------------ |
| Install (frozen lockfile), format, lint, package boundaries, build, typecheck          | pass                                             |
| Unit tests                                                                             | 47 files, 919 passed                             |
| Migrations, security, integration and contract tests (real PostgreSQL and Keycloak)    | 70 files, 748 passed, 6 skipped                  |
| Browser acceptance with axe, incl. M3 and M4 real-model journeys and admin pages       | 13 passed (M4 journey 1.6 min)                   |
| Persistence across a Postgres restart                                                  | pass                                             |
| Database failure drill: API degrades to 503, then recovers without a restart           | pass                                             |
| Backup and restore into a disposable database                                          | pass (backup 0.3 s, restore 0.9 s, verify 0.3 s) |
| Dependency audit: production strict; full audit with one documented dev-only exception | no known vulnerabilities                         |
| Secret scan (packed mirror, all history)                                               | 104 commits, no leaks                            |

The 6 skipped tests are the "service unreachable" variants that run only when Ollama or GitHub is
absent; their live counterparts ran. An earlier run at the same commit without Ollama running
passed with 9 db and 2 e2e tests skipped; it is not counted as the verification.
