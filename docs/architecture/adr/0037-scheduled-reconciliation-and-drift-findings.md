# ADR-0037: Scheduled reconciliation as the service principal, drift findings, and a local git repository adapter

- **Status:** Accepted
- **Date:** 2026-11-17
- **Owner:** platform
- **Requirements:** PRD INT-003 (second repository adapter, capability negotiation), INT-011
  (reconcile external-state drift), LIF-010 (reconcile changed API specs and consumers
  periodically; explicit discrepancies, never silent rewrites), NFR-014 (drift detection
  benchmark), KNW-010 (stale knowledge); amends ADR-0027 decision 4; builds on ADR-0025,
  ADR-0032, ADR-0036

## Context

ADR-0027 made reconciliation on demand only: a person with `integration.manage` re-read pull
requests and repositories. Scheduled reconciliation needed a non-human identity with tenant
context, which ADR-0036 introduced (the per-tenant service principal, `withServiceTx`). Nothing
compared the catalog's published contracts with the specs in source, nothing reported
dependencies on retired versions or long-unobserved edges, and the only repository adapter was
GitHub, so drift detection could not be measured offline.

## Decision

### 1. One reconciliation, two triggers

`ReconciliationService.run(ctx, companyId, {trigger})` is the single code path. A person runs it
with `POST /v1/companies/:id/reconciliation` (`integration.manage`, unchanged); the scheduler runs
it as the tenant's service principal. Every transaction goes through `actorTx` (apps/api
`common/actor-tx.ts`): `withTenantTx` for a person, `withServiceTx` (the only way to act as the
principal) for the scheduler. Audit rows and runs carry the actor's own kind (`service` or
`human`, enforced by RLS: `actor_type = auth.current_user_kind()`). The scheduler checks
`can('service', 'integration.reconcile')`; marking knowledge stale additionally requires
`knowledge.ingest`. No person's role holds either action (ADR-0036).

### 2. Schedules, claim and lease

- `reconciliation_schedules`: one per company, `interval_minutes` 15–10080, `enabled`. Configured
  with `PUT /v1/companies/:id/reconciliation-schedule` (`integration.manage`, `If-Match: "0"` to
  create, the current version to change); `GET` returns the default (`configured: false`, version 0) until one is stored. Only interval/enabled changes bump the version; the scheduler's
  bookkeeping (`next_run_at`, `last_run_at`, `claim_token`, `claimed_until`) never invalidates a
  person's ETag. The first run is due at creation; re-enabling makes it due again.
- The scheduler is a loop in the **API process** (`RECONCILIATION_SCHEDULER`, default on;
  `RECONCILIATION_POLL_MS`, default 60 s). It follows the relay pattern of ADR-0036:
  `auth.claim_reconciliation_schedules(limit ≤ 20, lease 60–3600 s)` is a flag-gated definer
  (`app.definer = 'reconciliation-claim'`) and the only cross-tenant read; it leases due, enabled
  schedules with `FOR UPDATE SKIP LOCKED` and a claim token and returns ids only. Each schedule is
  then re-checked (still claimed, still enabled) and run under `withServiceTx` for its tenant. The
  claim is released and `next_run_at = now() + interval` set whatever the outcome; a run that
  failed outright is still recorded with its error. Several API processes can run the loop:
  the lease (10 minutes) is renewed at least once a minute while the run works (between pull
  requests, repositories and interfaces, each bounded by its provider timeout), and re-checked in
  the transaction that records the run, so one schedule is never run twice concurrently; a run
  that lost its lease stops and is recorded as failed.
- Why the API process and not the worker: the reconciliation code (GitHub adapter factory,
  tenant credential resolution, knowledge invalidation) already lives in the API and the API
  already holds tenant credentials for verification (ADR-0036). Moving it to the worker would
  duplicate that code or give the worker the API's credentials. A Temporal schedule remains the
  upgrade path if runs need durable retries.
- `reconciliation_runs`: one immutable row per run — trigger (`schedule` ⇔ service ⇔
  `schedule_id`), actor, status (`succeeded` | `completed_with_failures`), counts, and up to 200
  failures. `GET /v1/companies/:id/reconciliation-runs` (`run.read`) lists the last 50.

### 3. Drift detection (LIF-010)

After pull requests and repositories are refreshed, the run computes four kinds of explicit
discrepancy and records them as `drift_findings`; it **never rewrites catalog data** (interfaces,
versions, dependencies, repositories' recorded identity are untouched):

| kind                       | subject         | detected when                                                                                                                                                                                                                                        |
| -------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `api_spec_drift`           | interface       | the interface has `source_repository_id` + `source_path` in a **verified** repository, a published version exists, and the file at the default-branch head is missing, not JSON, or its `contractDigest` differs from the latest published version's |
| `stale_repository`         | repository      | after re-verification the repository is `unreachable`/`stale`, or its last observation is older than 24 h (it could not be re-observed)                                                                                                              |
| `stale_dependency`         | dependency edge | an active, non-candidate edge whose interface version is `retired` (ADR-0039 lifecycle) or whose provider application is `retired`, or with no observation (`verified_at`, else `created_at`) in 90 days                                             |
| `consumer_missing_version` | access grant    | an approved, unexpired access grant whose consumer has no active dependency edge on any version of the interface in that environment                                                                                                                 |

- Interfaces record their source with `PATCH /v1/interfaces/:id {sourceRepositoryId, sourcePath}`
  (`catalog.write`; set together or cleared together; the repository must be in the interface's
  company — composite FK; the path is a safe relative path in the contract, the adapters and a
  database CHECK). Interfaces are not versioned rows, so no If-Match. Only `.json` sources are
  accepted (400 otherwise): published contracts are JSON and no YAML parser is a dependency.
- Applications change lifecycle with `PATCH /v1/applications/:id {lifecycleState}` (If-Match),
  forward only — planned → development → live → deprecated → retired; retired is terminal — in
  the API (409) and in a database trigger. Interface versions have their own lifecycle since ADR-0039
  (`active | deprecated | retired`); a dependency is stale when its version is retired or its
  provider application is.
- One open finding per (kind, subject) (partial unique index). Each finding has a fingerprint of
  what identifies the discrepancy (version + canonical source digest + reason, so reformatting a
  file is not a new discrepancy; reason; reason + version; grant). A run refreshes `last_seen_at` of a finding seen again (no new version), resolves as
  `no_longer_detected` a finding whose subject was evaluated and is clean (or now shows a
  different discrepancy), and records new ones. A subject whose source could not be read
  (adapter error, missing credential) is reported as a run failure and its open finding is left
  alone — an error never looks like a fix. An open `api_spec_drift` finding whose interface can no
  longer be compared at all (source cleared, repository no longer verified) is closed as
  `no_longer_detected` with that reason; one beyond the run's interface limit is left open.
- Findings name their actor: RLS requires `detected_by` (insert) and `resolved_by` (resolution)
  to be the user in context.
- People resolve with `POST /v1/drift-findings/:id/resolve {reason}` (`catalog.write`, If-Match,
  terminal; 409 when already resolved). An acknowledgement covers **one episode**: the same
  fingerprint is not raised again while the discrepancy lasts, and the first run that evaluates
  the subject clean sets `acknowledgement_lapsed_at` (the only change a resolved finding accepts),
  so a later recurrence is raised as a new finding. A new change in source has a new fingerprint
  and is a new finding at once.
- A new `api_spec_drift` finding marks the interface's current `api_spec` knowledge items stale
  (`KnowledgeIngestService.markInterfaceStale`, behind a savepoint like ingestion, audited as
  the actor). The operations summary counts open findings (`integrations.openDriftFindings`).
- `GET /v1/companies/:id/drift-findings?status=open|resolved|all&kind=&limit=` (`catalog.read`).

### 4. Repository adapters: `getFile` and a local git adapter (INT-003)

- `RepositoryService.getFile(owner, name, path, ref?)` returns the bytes, blob sha and size.
  GitHub uses the contents API (base64), refuses files over 1 MB (413; GitHub answers with
  `encoding: none` there) and maps a missing file to 404.
- `LocalGitRepositoryService` (packages/integrations) runs the real `git` CLI (`execFile`, no
  shell, fixed environment without system/global config, 10 s timeout, bounded output) against
  `<LOCAL_GIT_ROOT>/<owner>/<name>[.git]`. It declares capability `read` (repository info and
  single files); archives and writing operations answer 501 (nothing uses them for local
  repositories). Names are validated (no `.`/`..` names, no `..`, no leading `-` or `/` in paths
  or refs), and the resolved real path of the repository directory (symlinks followed) must be
  under the real root.
- **Trust boundary of the local adapter.** It is a development/test and operator tool, not a
  tenant-safe provider:
  - The repositories under `LOCAL_GIT_ROOT` are trusted. Git honours repository-local
    configuration and `.gitattributes`; reading blobs with `cat-file` runs no filters or hooks,
    but a hostile repository's own config is still loaded.
  - A `.git` gitfile, `objects/info/alternates` or similar indirection can point git at objects
    outside the root; the realpath check covers the repository directory only.
  - The root is shared by every tenant of the deployment: any tenant allowed to register a local
    repository can read any repository under it.
  - Therefore the root is operator-controlled, and the feature is off in production unless an
    operator turns it on deliberately (`ALLOW_LOCAL_GIT_REPOSITORIES=true`).
- Repositories gain provider `local_git` (`file://` source, no connection; CHECKs). Registration
  accepts `file://<LOCAL_GIT_ROOT>/<owner>/<name>` only when `ALLOW_LOCAL_GIT_REPOSITORIES` is on
  (default on only when the raw `NODE_ENV` is `development` or `test`; off when unset or in
  production) and `LOCAL_GIT_ROOT` is set. Verification of a local repository needs no
  connection (`RepositoryVerify.connectionId` is optional; required for GitHub).

## Alternatives considered

- **Worker cron with BYPASSRLS.** Rejected again: a per-tenant principal under RLS bounds a bug to
  one tenant's data, and the claim function returns ids only.
- **Rewrite the catalog from source** (publish the spec found in the repository). Rejected by
  LIF-010: reconciliation reports, people decide (publishing goes through the release gate).
- **Postgres advisory locks instead of a lease column.** A session-level advisory lock ties the
  claim to one pooled connection for the whole run; the lease survives connection churn and is
  visible in the table.
- **A fake repository service for the benchmark.** Rejected: the benchmark uses real git
  repositories through the second adapter, offline and deterministic.

## Consequences

- NFR-014 is measured by `tests/integration/reconciliation-benchmark.test.ts`: N = 20 interfaces,
  5 contract files changed in source, 3 retired versions with consumers, 2 aged repositories
  (observation 30 days old and no longer readable). It prints precision and recall and requires
  100% detection and no false positives (current result: 10/10, precision 1.000, recall 1.000).
- **Restricted knowledge.** The service principal's role is `service`, so restricted knowledge
  items (visible to owners/admins only, ADR-0031) are not marked stale by a scheduled run; a
  manual run by an owner/admin marks them. The run reports how many stayed current
  (`drift.restrictedKnowledgeNotMarked`, via `auth.restricted_api_spec_knowledge`, a definer that
  returns a count, never content). Amended by migration 0037: the count is reported for every
  actor that cannot read restricted items — the service principal and any person who is not an
  owner/admin (should a non-admin role ever run reconciliation) — and is 0 for owners/admins,
  whose runs mark those items.
- **Aged ≠ stale by itself.** A repository whose old observation can be renewed is re-verified
  and is not reported; only one that cannot be re-observed (unreachable, missing credential) is.
- A run reads at most 50 pull requests, 50 repositories and 500 interfaces per company; larger
  companies are covered over successive runs (oldest observations first) — interfaces are taken
  in registration order, so beyond 500 a later interface is not compared; the run records
  `drift.interfacesTruncated: true` when that happens. Raising this needs per-interface
  `last_compared_at` ordering.
- Runs execute inside the API process: long provider calls (10–30 s timeouts) occupy the loop,
  not request handling, but share the process's database pool.
- ADR-0027 decision 4 is amended: reconciliation runs on demand **and** on a schedule.
