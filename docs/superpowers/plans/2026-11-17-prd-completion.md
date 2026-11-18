# PRD Completion Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close every remaining PARTIAL and MISSING requirement in `docs/product/PRD.md` (P0 gaps first, then P1, then P2) with real, tested implementations. Where a requirement depends on an external system that is not available here, build a provider-neutral contract and a real adapter for a system that is available, and record the blocked part honestly in an ADR.

**Architecture:** This extends the existing modular monolith. Work happens in three places:
- `apps/api`: NestJS modules, one per area.
- `packages/database`: forward-only migrations `0009…`, plus Kysely types in `schema.ts`.
- `packages/contracts`: strict Zod schemas, and the OpenAPI `API_ROUTES` parity list.

Workflows go in `apps/worker`, UI in `apps/web`, and tests in `tests/`.

**Tech Stack:** Already pinned in the repo:
- TypeScript 6
- NestJS 12
- Next.js 16
- Kysely + PostgreSQL 17 (FORCE RLS)
- Temporal 1.25
- Zod 4
- Vitest 5
- Playwright 1.64
- Keycloak 26
- Ollama (`qwen3:4b`; its OpenAI-compatible `/v1` endpoint)

**Spec:** `docs/product/PRD.md` (v0.3) and `docs/architecture/SAD.md` (v0.2 + §26). Gap analysis: `docs/superpowers/plans/prd-gaps-2026-11-17.md`.

## Global Constraints

- Read `CLAUDE.md`. It is binding. In summary:
  - Every tenant table has ENABLE+FORCE RLS. The runtime policy checks `auth.current_tenant_id()` AND `auth.is_active_member()`.
  - Use composite `(tenant_id, …)` FKs.
  - Set context only through `withTenantTx`/`withUserTx`.
  - Never accept a tenant or company id from a request body as authority.
- The API connects as `app_runtime`. Migrations run as `aicos_owner`.
  - Grant column-level UPDATE only where it is needed.
  - Add each new table to `tests/security/db-privileges.test.ts` discovered coverage. It is discovered automatically: check that it passes.
- Every external input is validated with `.strict()` Zod schemas in `packages/contracts`.
  - Every new route goes into `API_ROUTES` in `packages/contracts/src/openapi.ts`, with an OpenAPI path. The parity test enforces this.
- Errors are RFC 9457 problems with codes from `packages/domain/src/errors.ts`.
  - Create routes accept `Idempotency-Key` (`runIdempotent`).
  - Mutations of versioned rows require `If-Match` (428/412).
- Fakes and stand-ins are forbidden:
  - no fake data, fake agent activity, placeholder features or "coming soon" UI;
  - no mock of tenant isolation in tests;
  - tests use real PostgreSQL and real Keycloak tokens (`tests/support/api.ts`).
- Security-relevant changes need negative tests: another tenant (404), no membership, wrong role (403), and a stale version (412) where it applies.
- Every mutation writes an audit event plus an outbox event through `recordChange` (`apps/api/src/audit/record.ts`).
- Separation of duties: a person never approves their own request.
- Pin exact dependency versions, using releases at least 14 days old (today is 2026-11-17, so 2026-11-03 or earlier). Prefer no new dependencies.
- Package boundaries: web never imports `database` or `authz`, and `domain` imports nothing.
- Git identity is always `Venkata Subbarao Gorantla <gvsrusa@gmail.com>`. Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Architectural decisions go in a new ADR under `docs/architecture/adr/` (next number 0029), with a row in its README.
- Commands:
  - `set -a; source .env; set +a` before any DB-backed test.
  - `pnpm exec vitest run --project db <files>` for DB-backed tests.
  - `pnpm exec vitest run --project unit <files>`.
  - `pnpm --filter <pkg> build` after changing a package other apps import (`@aicos/contracts`, `@aicos/database`, `@aicos/domain`, `@aicos/authz`, `@aicos/integrations`, `@aicos/agent-runtime`).
  - `pnpm exec eslint <paths>`, `pnpm exec prettier --write <paths>`, and `pnpm --filter @aicos/api exec tsc --noEmit -p .`.
- Migrations: each task that needs schema adds the next free number (`ls packages/database/src/migrations`), registers it in `migrations/index.ts`, adds its types to `schema.ts`, and adds a constraint test in `tests/migrations/`.

## Review Focus

1. **Cross-tenant and cross-company IDOR on every new id-bearing route.** Expect a uniform 404. Each task adds a table-driven negative test.
2. **Self-approval through any new approval path** (approvals, deprecation exceptions, reuse proposals, blueprints). Expect 403.
3. **External adapters that fail or time out.** Expect an explicit error state recorded and shown. Never silent success, never a fallback outside policy (NFR-010).
4. **Background or scheduled jobs acting without a human actor.** They must act through the explicit service principal (Task 9) and be audited as `actor_type='service'`.
5. **Untrusted content entering prompts** (knowledge, issue bodies, alerts). It must be wrapped as untrusted data (`untrusted()` in `agent-runtime`), never treated as instructions.

---

### Task 1: Organization structure, objectives, and work dependencies (ORG-002, ORG-003, WORK-002)

**Files:**
- New migration.
- `apps/api/src/catalog/*` (departments live in catalog today; check).
- `apps/api/src/runtime/runtime.service.ts` and controller (tasks, agents).
- New `apps/api/src/work/` module for objectives and dependencies.
- Contracts, OpenAPI.
- Web: company page (departments tree, objectives), project page (objective link), task page (dependencies, reviewer).
- Tests: `tests/integration/work.api.test.ts`.

**Requirements:**
- **Departments:**
  - Add `parent_department_id` (composite FK, cycle prevented by a trigger) and `manager_user_id` (must be an active member).
  - Add `PATCH /v1/departments/:id` with If-Match.
  - The response includes `parentDepartmentId` and `managerUserId`.
- **Agents:**
  - Add `department_id` and `reports_to_agent_id` (the same company).
  - Add `PATCH /v1/agents/:id` with If-Match, owner/admin (`agent.manage`). Allowed fields: name, roleTitle, instructions, allowedTools, modelRoute, status, departmentId, reportsToAgentId.
  - Agent status set: `active | paused | retired`. A transition to `retired` is terminal.
  - Each update bumps the agent `version`. Runs keep recording the version they used (RUN-001).
- **Objectives:**
  - Fields: `id, company_id, title, description, owner_user_id, status (proposed|active|achieved|abandoned), target_date, version`.
  - Routes: `POST/GET /v1/companies/:id/objectives`, `GET/PATCH /v1/objectives/:id`.
  - Projects get `objective_id` (nullable, same company), set at project create and update.
  - `GET /v1/objectives/:id` returns linked projects with task counts by state.
- **Generic task dependencies:**
  - `POST /v1/tasks/:id/dependencies {dependsOnTaskId, reason}` and `DELETE /v1/tasks/:id/dependencies/:dependsOnTaskId`.
    - The same company only.
    - No self-dependency.
    - Cycle detection with a recursive CTE, returning 409.
  - `GET /v1/tasks/:id` returns `dependsOn[]` and `blocks[]` with states.
  - A task with an unaccepted dependency cannot transition to `ready` or `running`. Return 409 with the blocking task named.
  - Accepting a task does not auto-unblock dependents. The UI lists the dependents that become unblocked, and a human moves them.
- **Task provenance (WORK-002):**
  - Add `reviewer_user_id` (an active member, set at create or update, never the assignee agent).
  - Add `source` (`human|capability_request|change_proposal|incident|tracker|blueprint`).
  - Add `source_ref` (uuid or text, nullable).
  - Existing creators set `source` correctly: capability flow → `capability_request`, impact migration tasks → `change_proposal`.
  - Acceptance (`in_review→accepted`) requires that the actor is the reviewer when one is set.
  - The task API exposes `outcome`, derived from the last transition and evidence.
- **Tests:**
  - Hierarchy cycle rejected.
  - Manager must be a member.
  - Objective CRUD with If-Match.
  - Dependency cycle returns 409.
  - Dependency blocks `ready`.
  - The reviewer-only acceptance rule.
  - Cross-tenant 404 on every new route.
  - Member vs auditor role checks.

- [ ] Write the failing tests, implement, run focused and then broader tests (`tests/integration/runtime.api.test.ts`, `reuse.api.test.ts`, `catalog.api.test.ts` must stay green), and commit.

### Task 2: Project dashboard, timeline, and requirements traceability (WORK-001, WORK-004)

**Files:**
- `apps/api/src/work/*`.
- Contracts, OpenAPI.
- Web: `apps/web/src/app/t/[tenantId]/p/[projectId]/page.tsx`, gaining dashboard sections.
- Tests: `tests/integration/dashboard.api.test.ts`.

**Requirements:**
- **`GET /v1/projects/:id/dashboard`:**
  - Tasks by state.
  - Blockers: the blocked tasks with the reason (dependency task, capability request, or failed run) and the next action owner.
  - Open capability requests (consumer and provider side).
  - The last 20 runs with outcome and usage.
  - Pending reviews.
  - Linked objective.
  - Everything comes from authoritative tables. Nothing is estimated.
- **`GET /v1/projects/:id/timeline?cursor`:**
  - A merged, keyset-paginated stream of task transitions, run state changes, PR observations, design reviews and capability decisions for the project.
  - Each item: `{at, kind, actorType, actorId, subject:{type,id}, summary}`.
- **Requirements entity:**
  - Fields: `id, project_id, key (REQ-n per project, unique), statement, rationale, status (draft|agreed|superseded), version`.
  - Routes: `POST/GET /v1/projects/:id/requirements`, `PATCH /v1/requirements/:id`.
  - Link table `requirement_links(requirement_id, subject_type in (task|design_brief|pull_request|evidence|interface_version), subject_id)`.
  - Routes: `POST /v1/requirements/:id/links` and `DELETE …/links/:linkId`.
- **Traceability:**
  - `GET /v1/requirements/:id/trace` returns linked tasks with state, design briefs, PRs, evidence and tests.
  - It flags `unverified` when no accepted task with evidence exists.
- **UI:**
  - Dashboard cards: counts, blockers list, recent runs, pending reviews.
  - Timeline list with "load older".
  - Requirements table with trace status.
  - All of it accessible.
- **Tests:**
  - Dashboard numbers match seeded real flows (create tasks through the API, transition, run via `startTestWorker` with `ScriptedModel` as in `tests/integration/m6-acceptance.api.test.ts`).
  - Timeline ordering and pagination.
  - Trace flags.
  - Cross-tenant 404.

- [ ] TDD, implement, commit.

### Task 3: Knowledge store with provenance, freshness, and kinds (KNW-001, KNW-002, KNW-003, KNW-008, KNW-009)

**Files:**
- New migration.
- New `apps/api/src/knowledge/` module.
- Contracts, OpenAPI.
- Web: `apps/web/src/app/t/[tenantId]/c/[companyId]/knowledge/page.tsx`, plus a nav item.
- `packages/agent-runtime` tool `knowledge_search`, with worker support.
- Tests: `tests/integration/knowledge.api.test.ts`.

**Requirements:**
- **Table `knowledge_items`:**
  - Columns:
    - `id, company_id`
    - `scope_type (company|project|agent|application)`, `scope_id`
    - `kind (fact|decision|summary|inference)`
    - `title, body` (≤ 50 KB)
    - `source_type (human|document|repository|api_spec|run_output|task_completion)`, `source_uri`, `source_revision`
    - `captured_at`, `valid_until` (nullable)
    - `classification (public|internal|confidential|restricted)`
    - `status (current|stale|invalidated|superseded)`, `superseded_by`
    - `author_type (human|agent|service)`, `author_id`
    - `version`
    - `tsvector` generated column with a GIN index.
  - **Authority rules (KNW-008):**
    - `fact` requires a `source_uri` or an authoritative `source_type`.
    - `decision` requires `author_type='human'`.
    - Agent-authored items can only be `summary` or `inference`, enforced by a DB CHECK and the API.
- **API:**
  - `POST /v1/companies/:id/knowledge` (create), `GET /v1/knowledge/:id`, `PATCH /v1/knowledge/:id` (If-Match; changes create a new version row, or `superseded_by`).
  - `POST /v1/knowledge/:id/invalidate {reason}`.
  - `GET /v1/companies/:id/knowledge/search?q&scopeType&scopeId&kind`.
    - Ranked full-text search.
    - Every hit carries `provenance {sourceType, sourceUri, sourceRevision, capturedAt}` and `freshness {status, ageDays, validUntil, isExpired}`.
    - `restricted` items are visible only to owner/admin.
- **Agent tool `knowledge_search`:**
  - Read-only.
  - Results wrapped with `untrusted()`.
  - Respects the run's company and classification (agents never see `restricted`).
  - Added to `TOOL_SPECS` and the policy UI labels.
- **UI:** knowledge list and search showing kind badges (fact, decision, summary, inference) visually distinct, provenance, freshness labels, and a create form.
- **Tests:**
  - Each kind's authority rules (agent cannot create `fact` or `decision`; a decision needs a human).
  - Search ranking and provenance fields.
  - Expired items flagged.
  - Restricted visibility by role.
  - Cross-tenant 404 and search isolation.
  - Tool returns wrapped results, through a `ScriptedModel` run.

- [ ] TDD, implement, commit.

### Task 4: Knowledge relationships, automatic ingestion, invalidation, and traversal (KNW-004, KNW-005, KNW-007, KNW-010, LIF-011 partial)

**Files:**
- New migration.
- `apps/api/src/knowledge/*`.
- Hooks in `catalog.service.ts` (version publish), `runtime.service.ts` (task accepted), `engineering.service.ts` (webhook/PR refresh).
- Tests: `tests/integration/knowledge-ingest.api.test.ts`.

**Requirements:**
- **Asset relationships (KNW-004):**
  - Table `asset_relations(from_type, from_id, relation, to_type, to_id, evidence_id, observed_at)`.
  - Types: product, application, repository, artifact, deployment, interface, data_asset.
  - Relations: `contains, built_from, produces, deployed_as, consumes, derives_from`.
  - Rows are derived from existing catalog FKs by triggers or the service, plus explicit `POST /v1/companies/:id/asset-relations` for `derives_from` (data lineage).
  - `GET /v1/assets/:type/:id/graph?depth≤4&direction=up|down` returns nodes and edges, using a recursive CTE with a cycle guard.
- **Impact traversal (KNW-007, LIF-011 lineage):**
  - Change proposals compute transitive consumers through `consumes` + `derives_from` up to depth 4.
  - They list them separately as `indirectConsumers`, with the path, and keep the coverage note.
- **Automatic ingestion (KNW-005):**
  - On task accepted with evidence: create a `summary` item, `source_type='task_completion'`, linked to the task and its evidence.
  - On interface version publish: create a `fact` item, `source_type='api_spec'`, with the digest as `source_revision`.
  - Ingestion failures are recorded in `knowledge_ingest_failures` (subject, error, at) and surfaced at `GET /v1/companies/:id/knowledge/ingest-failures`. They never fail the original transaction silently. Use a savepoint, then record the failure.
- **Invalidation (KNW-010):**
  - A new interface version marks earlier `api_spec` facts for that interface as `superseded`.
  - A PR refresh or webhook on a repository marks `repository`-sourced items whose `source_revision` differs from the observed head as `stale`.
- **Tests:**
  - Graph traversal with a cycle.
  - Indirect consumers appear in the proposal.
  - Ingestion on accept and publish.
  - Supersede on a new version.
  - Stale marking.
  - Ingest failure recorded (force a failure via an oversize body).
  - Cross-tenant graph isolation.

- [ ] TDD, implement, commit.

### Task 5: Approval policies and gated high-risk actions; first gated action is PR merge (ORG-005, OPS-003, NFR-002)

**Files:**
- New migration.
- New `apps/api/src/approvals/` module.
- `packages/agent-runtime` (risk classification).
- `apps/worker` (tool path).
- `packages/integrations` (`mergePullRequest` in `RepositoryService` + GitHub).
- ADR-0029.
- Web: approvals page decision UI.
- Tests: `tests/integration/approvals.api.test.ts`, plus a live merge in `coding-loop.live.test.ts` (guarded like the other live tests).

**Requirements:**
- **`approval_policies` (per company):**
  - `action` (`pull_request.merge | deployment.promote | data.export | knowledge.delete | <future>`).
  - `required_approvals (1-3)`.
  - `approver_role (owner|admin|member)`.
  - `expires_after_hours`.
  - `version`.
  - Defaults are seeded conservatively by a migration function on read: merge and promote need 1 owner/admin.
- **`approval_requests` (SAD §9.2):**
  - `action`, `target` (jsonb, the exact target: repository id, PR number, head SHA, environment…), `target_digest` (sha256 of the canonical target), `requested_by_type/id`, `policy_version`, `evidence_ids`.
  - `status (pending|approved|rejected|expired|revoked|executed|failed)`, `expires_at`.
- **`approval_decisions`:** append-only, `actor`, `decision`, `reason`.
- **Rules:**
  - A requester never approves their own request.
  - The required number of distinct approvers is enforced.
  - Expiry is checked at decision time and at execution time.
- **Execution re-checks immediately before the effect:**
  - status `approved` and not expired;
  - the policy version is still current, otherwise re-approval is needed;
  - the live target matches the digest (a PR head SHA unchanged on GitHub);
  - then it executes once (idempotency key = request id), records `executed` plus evidence, or `failed` with the provider error, redacted.
- **API:** `POST /v1/companies/:id/approval-requests`, `POST /v1/approval-requests/:id/decisions`, `POST /v1/approval-requests/:id/execute`, `GET` list and detail. Extend `GET /v1/tenants/:id/approvals` with these items.
- **Agent path (NFR-002):**
  - Add a tool risk class on `TOOL_SPECS`: `read|sandboxed|high`.
  - New tool `request_pull_request_merge` (high).
    - The worker never merges.
    - It creates an `approval_request` through a narrow worker-allowed insert (RLS run-bound like other worker writes) and returns `approval pending` to the model. The run completes normally.
  - Any `high` tool without the approval path is rejected by the gateway. Add a unit test that every `high` tool maps to an approval action.
- **`RepositoryService.mergePullRequest(owner, repo, number, expectedHeadSha)`:** GitHub `PUT /pulls/:n/merge` with `sha`, mapping 405/409 to conflict.
- **Tests:**
  - Self-approval returns 403.
  - Two-approver policy.
  - Expiry.
  - Policy-version change forces re-approval.
  - Changed head SHA blocks execution, using a target digest mismatch simulated by DB or GitHub.
  - Execute twice is idempotent.
  - Cross-tenant 404.
  - The worker tool creates a pending request and never merges.
  - Live merge test against `AICOS_DEMO_REPO` guarded by `GITHUB_TOKEN`: create a branch and PR via the adapter, approve as a second user, execute, observe merged.

- [ ] TDD, implement, ADR, commit.

### Task 6: Runtime routing, budgets, adapters, and authorization context (RUN-003, RUN-007, RUN-008, RUN-009, RUN-010, RUN-011, NFR-010, OPS-002)

**Files:**
- `packages/agent-runtime` (new `openai-compatible.ts` adapter; routing).
- `apps/worker/src/models.ts`, `activities.ts`, `workflows.ts`.
- `apps/api/src/runtime/*`.
- New migration.
- Web: policy page and run inspector.
- Tests: unit tests for routing, plus `tests/integration/routing.api.test.ts`.

**Requirements:**
- **OpenAI-compatible chat adapter (RUN-007):**
  - Implements `ModelAdapter` with tools and function-calling, using `fetch` to a configured base URL.
  - Route id form: `openai-compatible:<connectionAlias>:<model>`.
  - Endpoint and secret reference come from a new company-scoped `model_endpoints` table (`alias, base_url (https or loopback only), credential_ref` tenant-namespaced per ADR-0028, `price_per_1k_prompt_micros, price_per_1k_completion_micros`).
  - Live test against Ollama's OpenAI-compatible endpoint (`http://127.0.0.1:11434/v1`, `qwen3:4b`), guarded on Ollama availability like `runtime-recovery.test.ts`.
  - This is the adapter for open-weight and commercial OpenAI-compatible providers.
  - Other proprietary APIs: record in the ADR as blocked by unavailable credentials. Do not write untested adapters.
- **Cost budget (RUN-003):**
  - Add `max_cost_micros` to the execution policy and run limits.
  - Usage records `costMicros` computed from the endpoint's prices. Ollama native costs 0, and its prices are explicit.
  - Exceeding the budget gives `budget_exhausted`.
  - Network budget: record that the sandbox has no network (already true) as a policy field `sandboxNetwork: 'none'`, displayed. No other value is accepted.
- **Routing (RUN-008, RUN-009):**
  - Agent `modelRoutes`: an ordered list, preferred first. The old single `modelRoute` migrates into it.
  - Fallback happens only to the next route when it is also in `allowed_model_routes`, and only on provider unavailability (connection error, 5xx, timeout). It never happens on policy denial.
  - Each fallback emits a run event `MODEL_FALLBACK {from, to, reason}` and is shown in the inspector (NFR-010: never silent).
  - Policy `routing: 'ordered' | 'observed'`. `observed` orders the allowed routes by measured success rate, then p50 latency, then cost, over the last 50 calls per route from a `model_call_stats` table written by the worker after each call (RUN-009).
  - Routes with fewer than 5 samples keep their configured order.
- **Authorization context (RUN-010, RUN-011):**
  - Each run records `adapter_version` (package version string) and `authorization_context` jsonb:
    - the effective tools;
    - the connection ids and grant ids the run is allowed to use;
    - the policy version.
  - Integrations compatible with the task are selected per task: only the repository's own connection; only grants whose consumer application is owned by the task's project.
  - The run inspector shows it.
- **OPS-002:** the operations summary and run inspector show cost next to tokens.
- **Tests:**
  - Routing order logic (unit).
  - Fallback on simulated outage: point route 1 at a closed port, route 2 at Ollama; skipped when Ollama is down.
  - No fallback to a disallowed route.
  - Cost budget stop, using `ScriptedModel` with an endpoint price.
  - `authorization_context` contents.
  - `model_endpoints` cross-tenant 404.
  - A non-https remote `base_url` is rejected.

- [ ] TDD, implement, ADR (0030 or next), commit.

### Task 7: Private outbound-only worker pools (RUN-012)

**Files:**
- `apps/worker` (split activities by queue).
- `apps/api/src/runtime/*` (pools).
- New migration.
- `infrastructure/compose` (optional profile).
- ADR.
- Tests: `tests/integration/private-pool.test.ts`.

**Requirements:**
- **`worker_pools` (per company):**
  - `name`, `task_queue` (generated `pool-<uuid>`), `token_sha256`, `status`.
  - `POST /v1/companies/:id/worker-pools` returns a one-time pool token. `POST …/revoke`.
- **Agents may set `workerPoolId`.**
- **The `agentRun` workflow stays on the platform queue.**
  - The model-call and sandbox and workspace activities (`modelStep`, workspace tools, `run_tests`) are scheduled on the pool's task queue when one is set.
  - Database-touching activities (`startRun`, `runTool` for DB tools, `finishRun`) stay on the platform worker.
  - The private worker needs only an outbound Temporal connection, local models and its own repository token. It never receives DB credentials.
  - Entry point: `apps/worker/src/private-main.ts`, which registers only pool activities, plus a `PRIVATE_POOL_TOKEN` check.
    - The token is verified by the API at `POST /v1/worker-pools/heartbeat` (bearer pool token).
    - It records `last_seen_at` and `version`. A pool not seen for 2 minutes shows as offline.
    - A run on an offline pool fails fast with `pool_offline` instead of waiting.
- **Security:**
  - Pool activities receive only what they need: messages, tool specs, and a repository coordinate without a token.
  - Results come back as data and are re-validated by the platform worker before persistence.
- **Tests:**
  - A run routed to a pool executes its model step in a separately started private worker process with no `WORKER_DATABASE_URL` and a scripted model.
  - Revoked token rejected.
  - Offline pool returns `pool_offline`.
  - Cross-tenant pool 404.

- [ ] TDD, implement, ADR, commit.

### Task 8: Event delivery, scoped REST, MCP tool gateway, DB connector and export (INT-001, INT-005, INT-007, INT-012)

**Files:**
- New `apps/api/src/integrations/` module (or extend engineering).
- `packages/integrations` (`http.ts`, `mcp.ts`, `postgres-readonly.ts`).
- Worker tools.
- A new outbox-relay worker loop.
- Migration, ADR, web integrations page.
- Tests.

**Requirements:**
- **Integration definitions (INT-001):**
  - `connections.provider` is extended to `github|http|mcp|postgres`.
  - Lifecycle `pending|active|failed|revoked` with `POST /v1/connections/:id/revoke`.
  - Kind-specific config is validated by Zod per provider.
- **Outbox relay and event subscriptions (INT-012, INT-005):**
  - `event_subscriptions` (company, `event_types[]`, target https URL, or loopback in test, `secret_ref` tenant-namespaced, status).
  - A relay loop claims unpublished `outbox_events` (`FOR UPDATE SKIP LOCKED`, batch 50) as a dedicated service context.
    - Delivers a signed POST: HMAC-SHA256 header `X-AICOS-Signature`, `X-AICOS-Event-Id`.
    - Retries with backoff, up to 8 attempts, recorded in `event_deliveries`.
    - Sets `published_at` when all subscriptions succeed or are dead-lettered.
  - Inbox: `POST /webhooks/aicos/:subscriptionId` for cross-application events from other tenants' apps is NOT added. Inbox idempotency for supported events reuses the `webhook_deliveries` dedupe pattern. Document this in the ADR.
- **Scoped REST integration:**
  - The `http` connection stores `base_url` and an `allowed_paths` glob list.
  - Agent tool `http_request` (risk `high` for non-GET, which therefore needs Task 5 approval; GET is `read`) may call only allowed paths on that host.
  - Response capped at 256 KB, wrapped with `untrusted()`.
  - SSRF guard: resolve DNS and reject private and loopback addresses unless the connection is explicitly `allowPrivateNetwork` and the actor is an owner, so tests can hit a local server.
- **MCP gateway:**
  - The `mcp` connection targets a streamable-HTTP MCP server.
  - `tools/list` on verify stores the discovered tool names.
  - Admins grant specific MCP tools to agents (`mcp:<connection>:<tool>`).
  - Calls are executed by the worker with results wrapped as untrusted.
  - Tests start a tiny real MCP server in-process (minimal JSON-RPC implementation of `initialize`, `tools/list`, `tools/call`; no new dependency).
- **Read-only database connector (INT-007):**
  - The `postgres` connection with a credential reference.
  - Executed in a `READ ONLY` transaction with `statement_timeout` 5 s and a 1000-row cap.
  - Only `SELECT` statements, parsed by a conservative allow-list: first keyword SELECT or WITH, no semicolons. The read-only transaction is the real guard.
  - Data export: `POST /v1/connections/:id/exports {query}` creates a Task 5 approval request (`data.export`). On execution it writes a CSV artifact (`artifacts` table) and evidence.
  - Test against a throwaway database in the dev Postgres, using a test role created in the test.
- **Tests:**
  - Signature verification at the receiver.
  - Retry then success.
  - Dead letter after max attempts.
  - SKIP LOCKED with two relays gives no duplicate delivery.
  - SSRF rejection.
  - Path allow-list.
  - MCP list and call.
  - Read-only write attempt fails.
  - Export needs approval.
  - Cross-tenant 404.

- [ ] TDD, implement, ADR, commit.

### Task 9: Service principal, scheduled reconciliation, drift for API specs and consumers (INT-011, LIF-010, NFR-014)

**Files:**
- Migration.
- `apps/api/src/operations/*`.
- `apps/worker` (Temporal schedule/workflow) or an API scheduler.
- ADR amending ADR-0027.
- Tests: `tests/integration/reconciliation-scheduled.test.ts`.

**Requirements:**
- **Per-tenant service principal:**
  - A row in `users` with `kind='service'`, plus a membership with role `service`.
    - Extend the role enum. The authz matrix gives `service` only `integration.reconcile`, `knowledge.ingest` and `events.relay`.
    - It can never log in: there is no OIDC subject mapping.
  - Created on demand by a definer function. It is audited as `actor_type='service'`.
  - RLS functions treat it as an active member.
- **Schedules:**
  - `reconciliation_schedules` (company, `interval_minutes` ≥ 15, enabled).
  - A Temporal schedule, or a worker loop with an advisory-lock leader, runs reconciliation as the service principal.
  - Runs are recorded in `reconciliation_runs` with counts and failures.
- **Drift detection (LIF-010):**
  - For interfaces with a registered `source_path` in a verified repository, fetch the file at the default-branch head via `RepositoryService.getFile`.
  - Compare the digest with the latest published version.
  - On mismatch, record a `drift_findings` row (`kind: api_spec_drift | stale_repository | stale_dependency | consumer_missing_version`, subject, details, `detected_at`, `resolved_at`) and mark the related knowledge `stale`.
  - It never rewrites catalog data.
  - Dependency edges on retired versions, or with no observation in 90 days, are reported as `stale_dependency`.
- **API:** `GET /v1/companies/:id/drift-findings`, `POST /v1/drift-findings/:id/resolve {reason}`. The operations summary counts open findings.
- **NFR-014 benchmark:** `tests/integration/reconciliation-benchmark.test.ts`. Seed a catalog with N=20 interfaces, then introduce stale metadata intentionally:
  - change 5 repository files (use a local `RepositoryService` test double? NO: use a real local git-backed adapter if available; otherwise run against `AICOS_DEMO_REPO` behind a live guard);
  - retire 3 versions with consumers;
  - age 2 repositories.

  It asserts that 100% are detected and there are 0 false positives on the rest. Report precision and recall in the test output.
  - **Ruling:** implement a `LocalGitRepositoryService` (real git via `git` CLI on a temp repo) as a second `RepositoryService` implementation (INT-003 capability negotiation). The benchmark runs offline and deterministically.
- **Tests:** service principal cannot log in or act outside its matrix; schedule runs as the service principal; drift detection; resolve flow; cross-tenant.

- [ ] TDD, implement, ADR, commit.

### Task 10: Build, artifact, deployment metadata; release approvals; trace from deployed revision (LIF-009, OPS-003 deployment, KNW-004 deployment nodes)

**Files:**
- Migration.
- New `apps/api/src/releases/` module.
- `packages/integrations` (GitHub Actions workflow runs read; GitHub Deployments API).
- Web: application page "Releases".
- Tests.

**Requirements:**
- **Tables:**
  - `builds`: application, repository, revision SHA, `source (github_actions|manual|api)`, `external_id`, status, url, `started_at`/`finished_at`.
  - `artifacts_built`: build, name, digest, kind (container|package|bundle), uri.
  - `deployments`: application, environment, revision, artifact digest, status `requested|approved|in_progress|succeeded|failed|rolled_back`, `approval_request_id`, `external_id`.
- **Ingestion:**
  - `POST /v1/applications/:id/builds` (API source, with a service credential from M5 or a member) and the deployment record routes.
  - `POST /v1/repositories/:id/sync-builds` reads GitHub Actions workflow runs for recent PR heads through the adapter. It records the real terminal state: billing-blocked repositories will show none.
- **Production deployment (OPS-003):**
  - Promotion of a deployment to environment `production` requires an approved Task 5 approval (`deployment.promote`) whose target digest binds application + environment + revision + artifact digest.
  - Execution creates a GitHub Deployment (`POST /repos/:o/:r/deployments`) through the adapter, or, for `LocalGit`, records only. It sets the status from the provider.
  - Non-production environments need no approval unless a policy says so.
- **Trace (LIF-009 acceptance):**
  - `GET /v1/deployments/:id/trace` returns deployment → revision → PR(s) that contain it → task(s) → evidence and test results → design revision.
  - It uses `asset_relations` (`built_from`, `deployed_as`).
- **Tests:**
  - A production promote without approval returns 409.
  - With approval, the deployment executes.
  - A digest change invalidates the approval.
  - The trace returns the full chain for a seeded real flow.
  - Cross-tenant 404.
  - A live GitHub Deployments test, guarded.

- [ ] TDD, implement, commit.

### Task 11: Capability portfolio management (CAP-012, CAP-013, CAP-014, CAP-015, LIF-008)

**Files:**
- `apps/api/src/reuse/*`.
- Migration.
- Contracts, web (requests pages, interface page).
- Tests: extend `reuse.api.test.ts` or add `reuse-portfolio.api.test.ts`.

**Requirements:**
- **CAP-012 duplicates:**
  - On create, find open requests to the same provider application with similar title and outcome. Use `pg_trgm` similarity ≥ 0.45 if the extension is already available. Otherwise use tsvector overlap with a documented threshold. The ruling is to check `CREATE EXTENSION pg_trgm` permission in the migration; it is a trusted extension in PG17.
  - Return `possibleDuplicates` in the response.
  - A provider admin can `POST /v1/capability-requests/:id/consolidate {intoRequestId}`. Both requests then share one provider task and one delivery. Each keeps its own consumer verification and its own grants: authorization scopes are never merged.
- **CAP-013 prioritization:**
  - Provider-side fields `provider_priority`, `scheduled_for` (date), `capacity_note`.
  - `POST /v1/capability-requests/:id/schedule` (provider owner/admin) records a `scheduled` decision.
  - Provider queue view `GET /v1/projects/:id/capability-queue`, ordered by priority, then schedule, then age, with cross-company impact = count of consuming applications.
- **CAP-014 reuse proposals:**
  - `GET /v1/companies/:id/reuse-candidates` groups ≥ 3 requests across ≥ 2 provider applications with similar outcomes.
  - `POST /v1/companies/:id/reuse-proposals` records a proposal (cited request ids, rationale, proposed owner project) requiring human approval through Task 5, action `architecture.reuse`, with no self-approval.
- **CAP-015 multi-stage deprecation:**
  - Interface versions gain `lifecycle (active|deprecated|retired)`, `deprecated_at`, `sunset_date`.
  - `POST /v1/interface-versions/:id/deprecate {sunsetDate, replacementVersionId}` creates `consumer_migrations` rows per active consumer edge (status `pending|in_progress|migrated|exception`) and migration tasks in consumer projects (`source=change_proposal`).
  - `POST …/retire` is refused (409) while any consumer is not `migrated`, unless an approved exception exists (Task 5 action `contract.retire_exception`).
  - Retired versions cannot get new grants or dependencies.
- **LIF-008 migration plans:**
  - `GET /v1/change-proposals/:id/migration-plan` lists per consumer: the owning project, repositories, migration task, required contract tests, and status.
  - `POST …/approve-plan` (not the proposer) marks the plan approved and moves the tasks to `ready`.
- **Tests:**
  - Duplicate detection.
  - Consolidation keeps grants separate.
  - Schedule decisions.
  - Reuse proposal with no self-approval.
  - Deprecate creates migrations.
  - Retire blocked until migrated.
  - Exception path.
  - Plan approval.
  - Cross-tenant.

- [ ] TDD, implement, commit.

### Task 12: Design systems, deviation tracking, implemented-UI review, designer roles (DES-002, DES-005, DES-006, DES-008)

**Files:**
- Migration.
- `apps/api/src/design/*`.
- Web design pages.
- Tests: `tests/integration/design-system.api.test.ts`.

**Requirements:**
- **DES-005 design systems:**
  - `design_systems` (company, name).
  - `design_system_versions` (semantic version, `tokens` jsonb validated as a W3C-design-tokens subset of color, dimension, fontFamily, fontWeight, duration, `components` list `{name, html, css}`, digest, `published_by`; immutable).
  - Projects adopt a version (`project_design_systems`).
  - Briefs reference the adopted version.
  - The concept renderer injects the tokens as CSS custom properties.
  - Reuse across projects is shown on the design system page.
- **DES-002 roles:**
  - Agents and humans can hold a design role: agent `design_role (creative_director|product_designer|none)`; a human role comes from a membership-level role list in a new `member_roles` table.
  - A concept submission requires that the author holds `product_designer` or `creative_director`.
  - Brief approval requires `creative_director` or owner/admin, and never the author.
- **DES-008 and DES-006 implemented-UI review:**
  - `POST /v1/design-briefs/:id/implementation-reviews {pullRequestId, html}` renders the implemented page HTML with the same contained renderer.
  - Compares it with the approved concept render: a pixel diff of same-viewport screenshots using a minimal PNG decoder (PNG via node `zlib`; no new dependency), plus the axe results.
  - Stores the `deviation_score` and the screenshots.
  - If the deviation exceeds the threshold (configurable per brief, default 0.15 of pixels) or there is a new critical or serious a11y issue, the review status becomes `re_review_required` and blocks task acceptance (DES-004) until a human design re-review approves the deviation.
  - It links the approved design revision → PR → implementation render (DES-008).
- **Tests:**
  - Token injection visible in the render, by evaluating a CSS variable.
  - Role enforcement.
  - Deviation over threshold blocks acceptance.
  - Re-review unblocks.
  - Identical HTML gives deviation 0.
  - Cross-tenant.

- [ ] TDD, implement, commit.

### Task 13: Operations: incidents, alerts, vulnerabilities, test failures, remediation and change records, ownership, attestations (OPS-004, OPS-005, OPS-006)

**Files:**
- Migration.
- New `apps/api/src/incidents/` module.
- Integrations (GitHub Dependabot alerts and code scanning reads).
- Web: incidents pages, operations dashboard additions.
- Tests.

**Requirements:**
- **OPS-004 intake:**
  - `signals` table: `kind (incident|alert|vulnerability|test_failure)`, source, `external_id` (dedupe), severity, application, title, details (untrusted text), `received_at`, status.
  - Intake:
    1. Authenticated `POST /v1/companies/:id/signals` (member or service credential).
    2. A signed webhook `POST /webhooks/signals/:sourceId` with an HMAC secret reference (tenant-namespaced), deduplicated on `external_id`.
    3. `POST /v1/repositories/:id/sync-security-alerts` reading GitHub Dependabot alerts through the adapter (real; records a 403 or 404 as "not enabled").
  - Each new signal of severity ≥ the company threshold creates a work item task in the owning application's project (`source=incident`, `source_ref`) and links it.
- **OPS-005 remediation:**
  - `change_records` (task, summary, `rollback_plan` required, `risk (low|medium|high)`, `verification_plan`, status `draft|approved|implemented|verified|rolled_back`).
  - High-risk changes need Task 5 approval (`change.implement`).
  - Closing the incident requires a `verified` change record with evidence.
  - Rollback records link to deployments (Task 10) when one is involved.
- **OPS-006:**
  - Service ownership view: application → owning project → department → manager, plus on-call user (a new nullable field).
  - `policy_attestations`: periodic attestation by an owner/admin that a policy (approval policy, execution policy, grants list) was reviewed, with an expiry. The operations dashboard shows overdue attestations.
  - The operations dashboard adds open incidents by severity, MTTR over closed incidents (computed), vulnerabilities by severity, and change-failure rate (rolled-back / implemented).
- **Tests:**
  - Webhook signature and dedupe.
  - Task created and linked.
  - Change-record approval gate.
  - Incident close requires verification.
  - Attestation expiry.
  - Metrics computed from seeded real records.
  - Cross-tenant.

- [ ] TDD, implement, commit.

### Task 14: Blueprints and external tracker sync (ORG-006, WORK-003, INT-006)

**Files:**
- Migration.
- New `apps/api/src/blueprints/` and `apps/api/src/trackers/` modules.
- Integrations (GitHub Issues adapter).
- Web.
- Tests.

**Requirements:**
- **ORG-006 blueprints:**
  - `blueprints` (company, name), `blueprint_versions` (immutable content jsonb: departments tree, agent role templates without secrets, execution-policy defaults, approval policies, project templates with requirement and task templates; digest).
  - `POST /v1/companies/:id/blueprints/:bid/versions` captures from the current company.
  - `POST /v1/companies/:id/apply-blueprint {versionId, dryRun}` returns a plan, and applies idempotently (re-applying creates nothing new). It records `source=blueprint` on created tasks.
  - Blueprints can be shared within a tenant across companies, never across tenants.
- **WORK-003 and INT-006 tracker sync:**
  - `tracker_links` (task ↔ external issue: provider `github_issues`, repository, issue number, `last_synced_at`, `external_updated_at`, `local_version_synced`).
  - Mapping: title, body (description), state (open ↔ not accepted or cancelled; closed ↔ accepted or cancelled), labels ↔ source.
  - Conflict policy per link: `platform_wins | tracker_wins | manual`.
    - On a concurrent change with `manual`, record a `tracker_conflicts` row and change nothing.
  - Sync runs on demand (`POST /v1/tracker-links/:id/sync`) and via issue webhooks on the existing GitHub webhook intake (`issues` event → mark for sync).
  - Creating a link can create the issue (`POST /v1/tasks/:id/tracker-link {repositoryId, createIssue:true}`).
  - CI/CD adapter: covered by Task 10 (Actions runs, Deployments). Source-of-truth rules are documented in the ADR: the platform owns acceptance; GitHub owns PR, CI and issue state.
  - Other trackers (Jira, Linear) and ITSM, ERP, CRM, registries (INT-008): ADR records them as blocked by unavailable systems and credentials. The `TrackerService` interface allows adding them.
- **Tests:**
  - Blueprint capture and apply, idempotent, with dry run.
  - Cross-tenant blueprint refused.
  - Tracker sync both directions using the `LocalGit`-style test double? NO: GitHub issues have no local equivalent. Implement `TrackerService` with a GitHub implementation, and test the mapping and conflict logic as pure functions (unit) plus a guarded live test on `AICOS_DEMO_REPO` (create issue, sync, close).
  - The conflict path.

- [ ] TDD, implement, ADR, commit.

### Task 15: Operational NFR closure (NFR-003, NFR-006, NFR-008, NFR-009, NFR-011, NFR-005 refresh)

**Files:**
- `apps/api/src/health/*` (metrics).
- `docs/runbooks/*`.
- `tests/integration/correlation.e2e.test.ts`.
- `scripts/`.
- `tests/e2e/` (a11y additions).

**Requirements:**
- **NFR-011:** an integration test, from one user request carrying an `X-Request-Id`, through a task, a run (`ScriptedModel`), and a worker-created approval request (Task 5), to execution (merge via `LocalGit` or a guarded live test). It asserts that the same correlation id appears in `audit_events`, `run_events`, approval records and evidence. Fix any break found.
- **NFR-003:** verify and test PR creation idempotency in `publishChanges`: a retry after a simulated ack loss must find the existing PR by branch, not create a second one. Fix if needed.
- **NFR-008:**
  - `GET /metrics` on the management port: Prometheus text format, hand-written, no dependency. It exposes request counts and latency histograms per route template and status class, DB pool stats, and outbox lag.
  - `docs/runbooks/slo.md` defines the 99.9% control-plane availability SLO, SLIs from these metrics, error budget, and alert rules.
  - A test asserts the metrics format and counters.
- **NFR-009:** `docs/runbooks/backup-restore.md` defines RPO and RTO per deployment tier (local, single-node, HA), with a measured restore time from `scripts/restore-test.sh` (which prints elapsed time).
- **NFR-006:** extend the axe checks to every new page added in Tasks 1–14, through e2e journeys. Add a keyboard-only navigation e2e: tab order, focus visible, skip link, for the main flows. Add `docs/design/a11y-audit.md` with a manual audit checklist and results for core flows, performed by driving the app with Playwright keyboard steps and screen-reader landmarks inspection.
- **NFR-005:** rerun `scripts/perf-smoke.ts` (extended to the new list endpoints), record p95, keep it under 500 ms.

- [ ] Implement, run, commit.

### Task 16: Final documentation and acceptance

**Files:**
- `docs/milestones/PRD-completion-report.md`.
- SAD §26 rows.
- ADR index.
- PRD traceability: `docs/product/traceability.md`, a table of every requirement ID → implementation → tests → status.

**Requirements:**
- Every PRD row is DONE with evidence, or BLOCKED-EXTERNAL with the ADR reference and what was built instead.
- Run the clean-clone `pnpm verify` with `GITHUB_TOKEN` and record the results.

- [ ] Write, verify, commit.

### Task 17: LIF-011 completion (protocols, event schema evolution, environment graphs, change simulation) and RUN-007 CLI-harness ADR

**Files:** migration, `apps/api/src/catalog/*`, `apps/api/src/reuse/impact.service.ts`, `packages/application-catalog` (new diff rules), `apps/api/src/knowledge/asset-graph.service.ts`, contracts, OpenAPI, web interface page, tests (`tests/integration/lineage-protocols.api.test.ts`), ADR, `docs/product/traceability.md` rows LIF-011 and RUN-007.

- **Broader protocol support:**
  - Interfaces gain `protocol` (`openapi` | `asyncapi` | `json_schema_event`).
  - For `asyncapi`, accept AsyncAPI 2.x/3.x JSON documents, self-contained only, with no external `$ref`. Extract the channels and operations, and validate the structure with a strict Zod schema. Unknown or unsupported versions are refused.
  - `json_schema_event` covers a single event payload: Draft 2020-12, self-contained.
  - The digest, immutability, grants (operations = channel/action), dependencies and impact all work per protocol.
- **Event schema evolution:**
  - Add conservative compatibility rules `aicos-event-diff@1` for event payload schemas, from the consumer's perspective:
    - removing a field consumers read, or changing its type, is **breaking**;
    - a new required field the producer must send is **compatible** for consumers;
    - an enum widening is **potentially breaking**;
    - composed or unknown constructs are **unknown**.
  - Unit tests mirror the OpenAPI diff tests.
- **Environment-specific dependency graphs:** `GET /v1/assets/:type/:id/graph?environment=` filters by environment. Change proposals and capability impact list consumers per environment.
- **Change simulation:**
  - `POST /v1/interfaces/:id/change-simulations` takes a candidate contract. It runs the diff, direct consumers, indirect consumers (ADR-0032 traversal), affected grants and affected open capability requests.
  - It returns the full impact report and writes nothing: no proposal, no tasks, no audit beyond a read.
  - Tests assert that no rows are created.
- **RUN-007:** record third-party CLI harness adapters as BLOCKED-EXTERNAL in an ADR. No harness binaries or credentials are available. The provider-neutral `ModelAdapter` and the sandboxed workspace-tool harness are the extension points.
- Update the traceability rows for LIF-011 and RUN-007.

- [ ] TDD, implement, commit.
