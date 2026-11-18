# ADR-0042: Company blueprints, external tracker sync and neutral integration interfaces

- **Status:** Accepted
- **Date:** 2026-11-17
- **Owner:** platform
- **Requirements:** PRD ORG-006 (company/department blueprints), WORK-003 (external work trackers),
  INT-006 (issue/CI/CD adapters), INT-008 (ITSM, ERP, CRM, registries); builds on ADR-0025
  (flag-gated definers), ADR-0029 (department hierarchy, `tasks.source`), ADR-0030
  (requirements), ADR-0033 (approval policies), ADR-0034 (execution-policy cost and routing),
  ADR-0036 (service principal), ADR-0038 (GitHub Actions runs and deployments)

## Context

A company's structure — departments, agent roles, execution and approval policies, projects with
their requirements and planned tasks — is built by hand for every new company. Teams also keep
work in external trackers; the platform must stay the authority for acceptance while the tracker
remains useful. Further enterprise systems (Jira, Linear, ITSM, ERP, CRM, artifact registries)
are requested, but no such system or credential is available to build and verify against.

## Decision

### Blueprints (ORG-006, migration 0026)

1. `blueprints` (company, unique name) and immutable `blueprint_versions` (number per blueprint,
   `content` jsonb, `digest = sha256` of canonical JSON). Capture
   (`POST /v1/companies/:id/blueprints/:bid/versions`) reads the owning company: department tree
   (parents first), non-retired agents (name, role title, instructions, built-in tools, model
   routes, design role, department and reporting line by template key), the execution policy and
   approval policies the company set (none: defaults), non-archived projects with non-superseded
   requirements and tasks people planned (`source` human or blueprint, not cancelled, no tracker
   text). Never captured: people (managers, reviewers), secrets and credential references, worker
   pools, model endpoints, integration tools (`http:`/`mcp:` name one company's connections).
2. **Template keys.** Departments, agents and projects are keyed by slug (`department:eng`);
   requirements and tasks by their origin id (`project:core/task:<id>`) or the key they already
   carry. `departments`, `agents`, `projects`, `requirements` and `tasks` gain
   `blueprint_version_id` + `blueprint_key`, set only on insert (no UPDATE grant), the key unique
   per company.
3. **Apply** (`POST /v1/companies/:id/apply-blueprint {versionId, dryRun}`) plans every item as
   `create`, `present` (the key exists), `kept` (the company already set that policy; never
   overwritten) or `conflict` (the slug is held by an object without that key). A dry run returns
   the exact plan and writes nothing. Otherwise, in one transaction serialized per company: any
   conflict refuses the whole apply (409, nothing written); else missing objects are created
   (tasks with `source='blueprint'`, `source_ref=<version id>`), each audited, and a
   `blueprint_applications` row records the counts. Re-applying creates nothing. 201 when
   something was created, 200 otherwise; `Idempotency-Key` is honoured.
   3a. **Never silently weaker** (review fix): a policy item for a company still on the defaults is
   compared with the effective (default) policy. Fewer approvals, a lower approver role, a longer
   expiry or fewer gated environments (approval), or more tools/model routes or a higher limit
   (execution) plan the item as `weakens` with the weakenings named ("weakens default:
   approverRole admin → member") and it is not applied unless the request sets
   `allowWeakerPolicies: true`; then it is applied and a `blueprint.policy_weakened` audit event
   records each weakening. Equal or stricter policies are applied as `create`. An object created
   from the blueprint that is now archived (project) or retired (agent) is a conflict, not reused.
   Execution-policy tools in content are built-in only.
4. **Sharing:** blueprints are readable by the whole tenant (`GET /v1/blueprints`) and applicable
   to any of its companies; RLS makes another tenant's blueprint a 404. Creating, capturing and
   applying need `blueprint.manage` (owners and admins).

### Tracker sync (WORK-003, INT-006)

5. `TrackerService` (packages/integrations) is the provider-neutral interface: `getItem`,
   `createItem`, `updateItem` on a container. `GitHubIssuesTracker` implements it over the
   GitHub repository adapter (same token handling, base URL, timeouts and error mapping); a pull
   request number is refused as "not an issue".
6. `tracker_links` (one per task, one per issue): provider `github_issues`, repository, issue
   number/url, `conflict_policy` (`platform_wins | tracker_wins | manual`, default manual), the
   markers `local_version_synced` (task version) and `external_updated_at` (the issue's
   updated_at) at the last sync, `last_sync_status/error`, `needs_sync`. Creating a link either
   opens the issue from the task (`createIssue: true`; markers set: both sides in step) or links
   an existing issue (no markers: the first sync treats both sides as changed). A retried create
   with the same Idempotency-Key is answered before GitHub is called.
7. **Mapping:** title ↔ title; description ↔ body (cut at 10 000 characters); state: accepted or
   cancelled ↔ closed (`completed` / `not_planned`), anything else ↔ open; the platform writes
   one label `aicos:source:<source>` and keeps the tracker's other labels. Labels never change a
   task's source (provenance is fixed at creation).
8. **Change detection:** the platform side changed when `task.version > local_version_synced`;
   the tracker side when the issue's `updated_at > external_updated_at`. One side changed: it is
   copied. Both: `platform_wins` pushes, `tracker_wins` pulls, `manual` records a
   `tracker_conflicts` row (task and issue snapshots) and changes nothing. While a conflict is
   open, syncing changes nothing; an owner/admin (`tracker.resolve`, If-Match) picks a side.
9. **The platform owns acceptance; GitHub owns PR, CI and issue state.** A closed issue never
   accepts a task. It cancels the task only where a person could (proposed, ready, blocked,
   failed; recorded as a task transition by the syncing actor); a task in review records
   `closed_in_review`, a running task `closed_not_cancellable`; a reopened or edited issue of an
   accepted/cancelled task records `task_closed`. Choosing the tracker side for such a conflict is
   refused (409). PR state, checks and Actions runs stay as ADR-0005/0038 record them.
10. **Untrusted text.** Issue titles and bodies are written by outsiders. Pulled text sets the
    link's sticky `tracker_text_at`; the worker then gives the task's title and description to
    the model through `untrusted()` (acceptance criteria stay the platform's). Such tasks are not
    captured as blueprint task templates.
11. **Webhooks:** the existing GitHub intake records an `issues` delivery and, in the same
    transaction, `auth.flag_tracker_links` (flag-gated definer, ADR-0025) sets `needs_sync` on the
    links of that repository/issue — only for a delivery already recorded for that connection.
    Nothing is synced from the definer; `POST /v1/tracker-links/:id/sync` syncs in the member's
    context (`task.write`).
    11a. Both sides changed to the same mapped content (title, body, consistent state) is in sync,
    not a conflict. Marking a link synced checks the link's version: a webhook flag set meanwhile is
    kept; a conflict-policy change meanwhile refuses the sync (409).
    11b. **Inherent push race (accepted):** GitHub has no conditional write for issues, so an edit made
    on GitHub between our read and our PATCH is overwritten by a push. The window is the duration
    of one sync; the overwritten edit stays in GitHub's issue history, and its webhook flags the
    link again, so the next sync compares against the pushed state. Detecting it would need an
    ETag/If-Match on issue writes, which the API does not offer.
    11c. A link whose issue was opened but whose row was not stored (e.g. a concurrent link of the
    task, or an issue URL outside github.com, answered 409) is recorded as
    `tracker_link.orphaned_issue` with the issue number and closed as not planned (best effort).
    11d. **Scheduled sync (amendment, migration 0035).** Flagged links are also synced in the
    background by the tenant's service principal (`tracker.sync`, a service-only action), with the
    ADR-0037 claim/lease loop: `auth.claim_tracker_syncs` (definer, the only cross-tenant read)
    leases `needs_sync` links with `FOR UPDATE SKIP LOCKED` and a claim token
    (`sync_claim_token`, `sync_claimed_until`); each link is then synced through the same
    `TrackersService.sync` under RLS, re-checking the token, and audited as `service`. The lease
    alone (and the failure count, `sync_failures`, migration 0039) never bumps the link's version,
    so a person's If-Match stays valid; any other write, a no-op PATCH included, does. A link
    whose last sync recorded a conflict is not claimed (it waits for an owner/admin). Every failed
    scheduled sync is recorded on the link (`last_sync_status = 'failed'`, `last_sync_error`) and
    audited — a provider failure by the sync itself, a failure before reaching the tracker (no
    active connection, unavailable secret) by the scheduler — and keeps its lease as a growing
    back-off: 15 minutes, doubling per consecutive failure, at most 24 hours; a success resets it. `TRACKER_SYNC_SCHEDULER=false` turns the
    loop off in a process; `TRACKER_SYNC_POLL_MS` sets the pass interval (default 60 s).
12. **Failures** (unreachable, 5xx, 404, refused) are recorded on the link
    (`last_sync_status='failed'`, redacted error) and audited; transient ones answer 503 after
    recording. Reads and writes to GitHub run outside database transactions; what they change is
    written afterwards, after checking the task did not move (409 otherwise).

### INT-008 and other trackers: BLOCKED-EXTERNAL

13. Jira, Linear and other trackers, ITSM (ServiceNow, PagerDuty as a tracker), ERP, CRM and
    artifact/package registries are **blocked on external systems and credentials**: none is
    available to build and verify against, and the platform does not ship fake adapters. The
    neutral interfaces that admit them without schema redesign are:
    - `TrackerService` + `tracker_links.provider` (CHECK widened per provider by migration) for
      work trackers;
    - signed signal webhooks (ADR-0041) for ITSM incidents and alerts;
    - REST (`http:`) and MCP connections with approval-gated writes (ADR-0036) and the read-only
      database connector (INT-007) for ERP/CRM reads;
    - `RepositoryService` builds/artifacts (ADR-0038) for registries.
      CI/CD (GitHub Actions runs and Deployments) is covered by ADR-0038.

## Consequences

- New companies start from a reviewed structure in one call, repeatably; a blueprint never
  carries secrets, people or another company's connections, and never leaves its tenant.
- Applying never overwrites what a company decided (policies are kept; slug clashes refuse).
- Trackers and the platform stay consistent without either silently losing an edit; concurrent
  edits are either resolved by an explicit policy or wait for a person.
- Issue text reaches agents only as data.
- Flagged links are synced on demand by a member, or on a schedule by the service principal
  (decision 11d).
