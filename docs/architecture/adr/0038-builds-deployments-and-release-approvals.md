# ADR-0038: Builds, artifacts and deployments; production promotion gated by approval; the deployed-revision trace

- **Status:** Accepted (amends ADR-0032 decision 2 and ADR-0033 decision 1)
- **Date:** 2026-11-17
- **Owner:** platform
- **Requirements:** PRD LIF-009 (build/artifact/deployment metadata, trace a deployed revision
  back to work and verification), OPS-003 (explicit human approval for production deployment),
  KNW-004 (deployment nodes in the asset graph), INT-003 (capability negotiation), NFR-010
  (explicit error states); builds on ADR-0026, ADR-0032, ADR-0033, ADR-0037

## Context

The platform tracked work, pull requests and merges but nothing after the merge: no build, no
artifact, no deployment. Production deployment had no approval gate, and nothing answered "what
work and which verification is behind the revision running in production". ADR-0032 reserved
the `built_from` / `deployed_as` relations and the `deployment` asset type until records existed.

## Decisions

### 1. Records (migration 0019)

- `builds`: application, repository (of that application, checked by trigger), 40-hex revision,
  `source ∈ github_actions | manual | api`, external id (unique per repository and source),
  name, status `queued | in_progress | succeeded | failed | cancelled`, the provider's own
  `conclusion` kept beside the mapped status, url, start and finish. Reported builds (`api`,
  `manual`) are recorded finished; only CI runs are observed while running. Status moves forward
  only; a finished build is final.
- `artifacts_built`: immutable outputs (name, `sha256:` digest, `container | package | bundle`,
  uri) of a **succeeded** build only (trigger).
- `deployments`: application, environment (`development | staging | production`, the existing
  enum), revision, artifact digest, the build and artifact they resolve to, status, approval
  request, provider, external id/url, environment and log url, detail, `rolls_back_deployment_id`,
  requester, promoter, start/finish, version. A deployment must name an artifact a succeeded
  build of that application produced at that revision (checked on insert and on change).
- `pull_requests.merge_commit_sha`: recorded by the PR refresh (GitHub `merge_commit_sha`, only
  when merged — for open PRs GitHub reports a test merge) and by an approved merge.
- All three tables have ENABLE+FORCE RLS with the runtime policy
  (`auth.current_tenant_id()` AND `auth.is_active_member()`), composite tenant FKs, column-level
  UPDATE grants; inserts must name the person in context (`recorded_by`, `created_by`,
  `requested_by`); a promotion must name the promoter in context.

### 2. Deployment state machine in the database

`requested → approved → in_progress → succeeded | failed`, `succeeded → rolled_back`, enforced by
`deployment_guard`. Further rules in the same trigger and CHECKs:

- Only a requested deployment may change its artifact (revision, digest, build, artifact).
- The approval request is bound only on `requested → approved`; it must be an **approved
  `deployment.promote`** whose target names exactly this deployment, application, environment,
  revision and artifact digest.
- A production deployment never leaves `requested` without an approval request (CHECK).
- `rolled_back` is reached only when a deployment whose `rolls_back_deployment_id` names it has
  succeeded; a rollback must name a succeeded deployment of the same application and
  environment at another revision.
- At most one deployment per application and environment is `approved`/`in_progress`.
- Promotion details (promoter, provider, start) are set once; finished deployments do not change.

### 3. Promotion and approval (OPS-003)

- `deployment.promote` is a registered gated action (ADR-0033). The target is
  `{deploymentId, applicationId, environment, revision, artifactDigest}`; its digest binds the
  approval to exactly that artifact at that revision in that environment.
- **Gated environments.** `approval_policies.gated_environments` (deployment.promote only, must
  include production) lists the environments whose promotion needs approval; the default is
  production only. `PUT /v1/companies/:id/approval-policies/deployment.promote` accepts
  `gatedEnvironments`; other actions refuse it (400). Changing it is a new policy version, so
  open requests are re-approved (ADR-0033 decision 6).
- `POST /v1/deployments/:id/promote` (If-Match): for a gated environment it finds an approved
  request for this deployment and **executes it through the approval path** (row lock, expiry,
  policy version, distinct approvers, separation of duties, digest — all re-checked; at most
  once by request id). Without one: 409. Executing the request at
  `/v1/approval-requests/:id/execute` is equivalent. Non-gated environments promote directly.
- **The executor re-checks the live deployment** under `FOR UPDATE NOWAIT` immediately before
  the effect: if its revision or artifact digest changed after approval (e.g. it was re-pointed
  at a rebuilt artifact with `PATCH /v1/deployments/:id`), the request is closed `failed` and
  the promotion answers 409; a new approval is needed.
- **Effect.** For a GitHub repository with an active connection: `POST /repos/:o/:r/deployments`
  with `ref` = the exact revision, `auto_merge: false`, `production_environment` for production,
  and GitHub's default status-check verification left on (the platform does not bypass CI).
  The deployment becomes `in_progress` with `provider: github` and the GitHub deployment id.
  For a local git repository nothing external exists to record it: `provider: none`, recorded
  in the platform only, and the detail says so.
- **Errors (NFR-010).** A permanent provider refusal (e.g. 409 "commit status checks failed")
  ends the deployment `failed` with the redacted reason and the approval `failed`; a transient
  error (5xx, rate limit) or a missing connection changes nothing (503/409) and the approval
  stays approved.
- **Outcome.** The deploying pipeline's outcome is either read from GitHub
  (`POST /v1/deployments/:id/refresh`: latest deployment status `success` → succeeded,
  `failure | error` → failed, anything else stays in progress with the state in the detail) or
  reported (`POST /v1/deployments/:id/report`, If-Match), which for a GitHub deployment first
  posts the status to GitHub and records nothing if GitHub refuses.
- The platform does not perform rollouts itself: it records and gates them, and GitHub
  Deployments signals the company's own deploying pipeline.

### 4. Build ingestion: members only (ruling on service credentials)

`POST /v1/applications/:id/builds` accepts builds from **members with `catalog.write`** (people,
or a pipeline using a member's token through the API). Accepting a deployed application's
service credential (ADR-0026) was considered: it would need a credential lookup without an
access grant (the existing definer joins grants), a second token audience (`builds:<id>`), a
route that bypasses the OIDC guard, and acting as the tenant service principal with a new
service-only action. That is a new authentication path into a write route; it is deferred to its
own ADR rather than added here. Builds record `recorded_by` (the person) and are audited as
`human`.

### 5. GitHub Actions workflow runs (INT-003)

`POST /v1/repositories/:id/sync-builds` (`integration.manage`) reads
`GET /repos/:o/:r/actions/runs?head_sha=` for the head and merge commit of the repository's 20
most recent pull requests and records each run as a `github_actions` build (moving existing ones
forward). It records exactly what GitHub returns: no runs gives `result: none`; a run that GitHub
could not start (billing-blocked Actions report `failure`/`startup_failure`) is recorded `failed`
with that conclusion. A provider failure is an error (503/409), never an empty result. Local git
repositories do not offer the `workflow_runs` capability (409). Runs carry no artifacts; artifacts
come from reported builds.

### 6. Asset relations (amends ADR-0032 decision 2)

New shapes: `application produces artifact`, `artifact built_from repository` (written with a
reported build's artifacts) and `artifact deployed_as deployment` (written at promotion, when the
artifact is fixed). `asset_exists` treats built artifacts as artifacts and deployments as records;
the graph endpoint names them.

### 7. Trace (LIF-009)

`GET /v1/deployments/:id/trace` returns: the deployment; the artifact through `deployed_as` (or the
deployment record while still requested, marked `via: deployment_record`); the repository through
`built_from`; pull requests of that repository whose **head commit or observed merge commit** is
the revision (`matchedBy`); for each, its task, the evidence on the task, its pull requests and
runs split into tests (`ci_check`, `contract_test`, `consumer_test`, `provider_test`) and other
evidence; and the task's design brief (with its record version) and approved concept. Every link
is `{status: known, value}` or `{status: unknown, reason}`: whether a revision contains a pull
request through later commits is not computed, so an unknown link means "not established".

### 8. Fix round 1 (review)

- **Outcomes cannot be forged.** `report` is accepted only for `provider: none` deployments; a
  GitHub deployment's outcome comes only from GitHub (`refresh`). The database enforces it: the
  guard reads a transaction-local `app.deployment_outcome` set by the code path —
  `github` (refresh), `refused` (provider refusal at promotion) or `abandon` — and refuses a
  GitHub deployment's `succeeded` from anything but `github`, and its `failed` from anything but
  those three. For a platform-only production deployment, reporting `succeeded` needs an owner
  or admin (API) who is not the human who asked for the approval (API and trigger).
  `app.deployment_outcome` is a code-path trust signal under the same boundary as ADR-0036's
  service principal: any holder of an `app_runtime` connection could set it, so it guards against
  API logic errors (a code path writing an outcome it does not own), not against compromised code.
- **Abandon.** `POST /v1/deployments/:id/abandon {reason}` (owners and admins, If-Match) moves an
  `approved` or `in_progress` deployment to `failed` locally, writes no provider status, records
  `Abandoned: <reason>` and audits it; `approved → failed` is allowed only with the `abandon`
  source. This frees the one-in-flight slot of the application and environment.
- **Idempotent promotion.** Before creating a GitHub Deployment the executor lists GitHub
  deployments of that revision and environment and reuses one whose payload names this
  deployment (an earlier attempt whose response was lost). A failed lookup (any provider error) is
  treated as transient (503, the deployment stays `requested`): it says nothing about the
  deployment, and creating one without it could duplicate an earlier attempt's (Task 11).
- **Policy-gated environments in the database too.** The guard refuses `requested → approved`
  without an approval for any environment the company's `deployment.promote` policy gates
  (production when there is no policy), not only in the API.
- **Refusal answers are consistent.** A permanent provider refusal ends the deployment `failed`
  (committed) and answers **409** on both the direct and the approval path.
- **Rollback** may name only the deployment live in that environment (the latest succeeded one)
  and must return to a revision that succeeded there before it (API and trigger).
- **Approvals only where needed.** A `deployment.promote` request for an environment the policy
  does not gate is refused (409) instead of being left open.
- **Trace evidence is labelled, not filtered:** each item carries the commit it describes (where
  it names one, e.g. a check run's head) and `revisionMatch` = `deployed_revision`,
  `different_revision` or `unknown`.
- `refresh` requires the repository's connection to be an active GitHub connection.

## Alternatives considered

- **Deployments as approval requests only** (no table): no record of what is running, no rollback
  link, nothing for the trace or the graph.
- **Bypassing GitHub's status-check verification** (`required_contexts: []`): would let the
  platform deploy commits whose CI failed. The approval gate is in addition to CI, not instead.
- **Inferring PR containment from commit ranges**: needs a compare call per PR and is wrong after
  force pushes; recording merge commits gives exact matches, and the rest is reported unknown.

## Consequences

- One promotion per application and environment is in flight at a time; a deployment never
  reported stays in progress until its outcome is reported or read from GitHub.
- Live check: on the demo repository Actions is billing-blocked, so its head commit has a failed
  `ci` run; sync records it `failed`, and GitHub refuses a deployment of that commit (409 "Commit
  status checks failed") — recorded as a failed deployment.

## Verification

- `tests/migrations/releases.test.ts`: build/artifact/deployment constraints, the state machine,
  production approval binding, rollback, RLS and column grants, gated environments, relation shapes.
- `tests/integration/releases.api.test.ts`: builds (idempotent, relations), workflow-run sync
  (none, runs, forward moves, provider failure, local git 409, role 403, tenant 404), production
  promote without approval 409, approved promotion executes as a GitHub Deployment, digest change
  invalidates the approval, provider refusal recorded, transient error changes nothing, local git
  record-only, rollback, policy-gated staging, the full trace for a seeded flow, unknown links,
  cross-tenant 404 on every id-bearing route.
- `tests/integration/releases.live.test.ts` (guarded by `GITHUB_TOKEN`, `AICOS_DEMO_REPO`).
- `packages/integrations/src/integrations.test.ts`: workflow runs, deployments, statuses.
