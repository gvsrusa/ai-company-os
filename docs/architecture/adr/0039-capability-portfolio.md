# ADR-0039: Capability portfolio — duplicates, consolidation, provider scheduling, reuse proposals, multi-stage deprecation and migration plans

- **Status:** Accepted (amends ADR-0026, ADR-0033 decision 1, ADR-0037 drift kinds)
- **Date:** 2026-11-17
- **Owner:** platform
- **Requirements:** PRD CAP-012 (duplicates, consolidation), CAP-013 (provider prioritization and
  scheduling), CAP-014 (reuse proposals), CAP-015 (multi-stage deprecation), LIF-008 (migration
  plans); builds on ADR-0022, ADR-0026, ADR-0029, ADR-0033, ADR-0037

## Context

ADR-0026 made cross-team capability requests, grants and the change gate work one request at a
time. Nothing noticed two teams asking the same provider for the same thing, the provider had no
recorded way to order its incoming work, recurring needs spread over several providers stayed
invisible, interface versions could only be added (never deprecated or retired), and a breaking
change created migration tasks without a plan anyone approved.

## Decisions

### 1. Similarity with pg_trgm (migration 0020)

`pg_trgm` is a trusted extension in PostgreSQL 17, so the migration owner (`aicos_owner`, not a
superuser) creates it: `CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA extensions`. The
extension's functions are owned by the bootstrap superuser and executable by PUBLIC, so they live
in a private `extensions` schema: PUBLIC has no USAGE, `app_runtime` has. The privilege test
("PUBLIC executes nothing in public/auth") is unaffected. No trigram index: comparisons are
bounded (one provider's open requests; the 300 most recent requests of a company).

### 2. Duplicates and consolidation (CAP-012)

- On create and on read, a request lists **possible duplicates**: open requests (not rejected,
  cancelled, expired or verified-closed) to the same provider application whose
  `similarity(title || ' ' || requested_outcome)` is **≥ 0.45**, best first, at most 10. A hint,
  never an automatic merge.
- `POST /v1/capability-requests/:id/consolidate {intoRequestId, reason}` (If-Match on the request
  being consolidated) is **provider-side**: an owner or admin who requested neither request. The
  duplicate must not be accepted yet (submitted, triage, needs clarification); the primary must
  still be open provider work; both go to the same provider application; no chains (the primary is
  not consolidated and the duplicate carries no consolidated requests) — enforced again by a
  trigger. Un-consolidation is not offered.
- After consolidation the duplicate **follows** the primary along the provider path, one legal
  transition at a time, each recorded on the duplicate with the primary named in the reason:
  triage, accept (same `provider_task_id`; the duplicate's own blocked tasks gain a dependency on
  that one task), start, review, rework, reject/alternative, and delivery (same
  `delivered_version_id` and evidence; the duplicate's own blocked tasks are released). Provider
  actions and delivery directly on a consolidated request are refused (409) while its primary is
  open; if the primary is cancelled or expires, the duplicate is driven on its own again.
- **Never merged:** each request keeps its own blocked tasks, its own consumer verification
  (`published` → `verified_closed` per request) and its own grants. Access grants are not linked to
  requests at all; consolidation never touches them.
- `consolidated` decisions are appended to both requests with `related_request_id`.

### 3. Provider scheduling and queue (CAP-013)

- `capability_requests.provider_priority` (1–4), `scheduled_for` (date), `capacity_note`.
- `POST /v1/capability-requests/:id/schedule` (If-Match; owner/admin who is not the requester;
  open, unconsolidated requests) sets them and appends a `scheduled` decision carrying the same
  values; history is append-only (`capability_decisions` is immutable).
- `GET /v1/projects/:id/capability-queue` lists the project's open primary requests ordered by
  provider priority (unset last), planned date (unset last), then age, with the number of distinct
  consuming applications waiting on the work (consolidated requests included) and their blocked
  tasks.
- `date` columns are returned by the API's pool as ISO strings (type parser in `createDb`).

### 4. Reuse candidates and proposals (CAP-014)

- `GET /v1/companies/:id/reuse-candidates`: pairwise outcome similarity ≥ 0.45 among the company's
  300 most recent non-cancelled, non-expired requests; connected groups of **≥ 3 requests across
  ≥ 2 provider applications** are reported with their minimum pairwise similarity.
- `POST /v1/companies/:id/reuse-proposals {requestIds (≥ 2), rationale, proposedOwnerProjectId}`
  (Idempotency-Key) records `reuse_proposals` + `reuse_proposal_requests` and, in the same
  transaction, raises an `architecture.reuse` approval as the proposer. The action's resolver
  admits only the proposer, so the registry's "the requester never decides" rule means the
  proposer can never approve their own proposal. Execution re-reads the proposal (owner project,
  cited requests, rationale digest) and marks it `accepted`. Acceptance records the decision; it
  does not restructure anything by itself.

### 5. Multi-stage deprecation (CAP-015)

- `interface_versions` gains `lifecycle` (`active → deprecated → retired`, forward only),
  `deprecated_at`, `sunset_date`, `replacement_version_id` (an active version of the same
  interface), `retired_at` and `lifecycle_version` (If-Match). The immutable-row trigger is
  replaced by a guard that still refuses every change to contract columns (ADR-0022) and deletes;
  only lifecycle columns move.
- `POST /v1/interface-versions/:id/deprecate {sunsetDate (future), replacementVersionId?, reason}`
  (owner/admin) creates, for each active non-candidate consumer edge, a `consumer_migrations` row
  (`pending | in_progress | migrated | exception`) and a migration task in the consumer's owning
  project (`source = change_proposal`, `source_ref = interface_version:<id>`).
- `POST /v1/consumer-migrations/:id/status {in_progress | migrated}` (If-Match): `migrated`
  requires the migration task to be **accepted** (reviewed work) and retires the consumer's edge
  on the deprecated version.
- `POST /v1/interface-versions/:id/retire` (owner/admin, If-Match) is refused (409) while any
  consumer has not migrated (unmigrated migrations plus remaining active edges), **unless** an
  **executed** `contract.retire_exception` approval exists whose target digest binds exactly
  `{interfaceVersionId, unmigratedConsumerApplicationIds (sorted)}` for the current state.
  Executing that approval re-checks the list and marks the remaining migrations `exception`. Any
  change in who is left behind changes the digest, so a new approval is needed.
- Retired versions refuse new dependency edges, and an interface without any unretired version
  refuses new access grants and the approval of pending ones — in the API and by database
  triggers.

### 6. Migration plans (LIF-008)

- `GET /v1/change-proposals/:id/migration-plan` lists each known consumer with its owning
  project, registered repositories, migration task, the required consumer contract tests against
  the candidate digest, its status (from the task) and the unaccepted dependencies it waits on.
- `POST /v1/change-proposals/:id/approve-plan {reason}` (owner/admin, If-Match on the proposal; the
  proposer is refused, also by a CHECK) records the approval and moves each migration task from
  `proposed` to `ready` **only** when it has no other unaccepted dependency (ORG-003, the Task 1
  gate); the rest stay proposed and are listed as waiting.

### 7. Drift (amends ADR-0037)

`stale_dependency` now uses the version lifecycle: an active, non-candidate edge whose version is
`retired`, or whose provider application is retired, is reported as `retired_version`.

### 8. Fix round 1 (review)

- **Same environment only.** Consolidation is refused (409) when the two requests need different
  target environments. Defense in depth: when a delivery is propagated, a follower whose
  environment is not among the delivered version's environments is not published; it stays where
  it is with a `delivery_not_applicable` decision naming the primary.
- **Released followers.** When a primary is cancelled, expired or rejected, each consolidated
  request still open gets a `consolidation_released` decision and is driven on its own again: it
  appears in the provider queue, can be scheduled and acted on (the same predicate as the
  "consolidated into an open primary" refusal). It keeps the shared provider task it already had.
- **Separation of duties.** `scheduled`, `consolidated`, `consolidation_released` and
  `delivery_not_applicable` decisions count as provider-side actions: their actors cannot verify
  the consumer side.
- **Lifecycle concurrency.** `deprecate` and `retire` lock the version row and update with a
  `lifecycle_version` predicate; a concurrent change answers 412 (stale version) or 409 (the guard
  refused the transition), never 500. Migration 0021 makes the guard refuse
  `deprecated → deprecated` (a deprecation is recorded once). Version-predicate misses in request
  transitions, scheduling and consolidation answer 412.
- **Late consumers.** Declaring a dependency on an already deprecated version opens its consumer
  migration and migration task through the same path as deprecation.
- **Grant backstop scope.** The database trigger refuses a new or newly approved grant only when
  the interface has no unretired version in **any** environment; the API refuses per environment.
  An environment-specific trigger was stricter than the requirement and broke arranged fixtures;
  the API check is the precise one, the trigger the backstop.
- **pg_trgm placement check.** `CREATE EXTENSION IF NOT EXISTS … WITH SCHEMA extensions` is a
  silent no-op when pg_trgm already exists elsewhere. Migration 0021 fails with an explicit
  message unless the extension's namespace is `extensions` (a migration, not a startup check, so
  a misplaced installation stops deployment before the API runs).
- `POST /v1/consumer-migrations/:id/status` returns the updated migration's version as ETag.

## Alternatives considered

- **tsvector overlap** instead of pg_trgm: works without an extension but misses near-identical
  wording with different stems and needs a hand-tuned overlap threshold. pg_trgm was available.
- **Merging consolidated requests into one row**: would merge consumer verification and blur which
  team's grants and blocked work are which; rejected by the ruling that authorization scopes are
  never merged.
- **A separate lifecycle table** keeping `interface_versions` fully immutable: cleaner
  immutability, but every catalog read would need a join for a property of the version itself.
  The column guard keeps the contract immutable at the same strength.
- **Marking a migration `migrated` by hand**: an unverifiable claim; tying it to an accepted task
  keeps it to reviewed work.

## Consequences

- A consolidated request's history shows provider steps it did not receive directly; each names
  the primary in its reason.
- Reuse candidates compare up to 300 requests pairwise (≈45 000 similarity calls) per read; a
  trigram index becomes necessary if that window grows.
- Retiring a version leaves existing grants and edges as they are (reported by drift), it only
  refuses new ones.
- `capability_decisions`, `consumer_migrations`, `reuse_proposals`, `reuse_proposal_requests`
  follow the RLS pattern (ENABLE + FORCE, tenant + active member) with column-level UPDATE grants.

## Verification

- `tests/integration/reuse-portfolio.api.test.ts`: duplicates, consolidation (roles, requesters,
  stale, other tenant), shared task and delivery with separate verification and grants,
  scheduled decisions and queue order, reuse candidates and proposal with no self-approval,
  migration plan and approval with the dependency gate, deprecation, retirement refused until
  migrated, the exception path, retired versions refusing edges and grants, and a table-driven
  cross-tenant 404 check of every new route.
- `tests/migrations/portfolio.test.ts`: database constraints and triggers.
- `tests/integration/reconciliation-benchmark.test.ts`: a version retired on its own is detected.
