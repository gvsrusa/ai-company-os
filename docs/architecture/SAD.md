# AI Company OS — Software Architecture Document

**SAD version:** 0.2 (cross-team capability evolution architecture)  
**Source PRD:** [AI Company OS PRD v0.3](../product/PRD.md)  
**Date:** 15 November 2026  
**Status:** Proposed; no component described here is claimed to have been implemented or verified.  
**Primary audience:** Founder, product, design, platform engineering, security, QA, and future maintainers.

## Document contract

- **Decided:** an architectural default we recommend adopting for the first implementation; still subject to engineering review.
- **Proposed:** a concrete design needing validation or a spike.
- **Reserved:** a forward-compatible boundary deliberately not implemented in Milestone 1.
- **M1:** executable foundation. **P0:** integrated product beta, assembled across M1–M6. **P1/P2:** subsequent product expansion.
- **Source of truth:** the owning business system remains authoritative. AI Company OS stores governed metadata, work state, provenance, and verified observations.
- **Verification rule:** architecture text, diagrams, and example SQL are specifications—not proof of deployed functionality.
- **Revision note:** v0.2 adds owner-routed capability enhancement requests, their state machine, cross-project dependency semantics, API/data contracts, and a real missing-capability beta acceptance case.

## 1. Architecture executive decision

AI Company OS is a **company and application-lifecycle control plane** that coordinates governed AI work and external enterprise services. Its differentiated unit of value is a **portfolio of real products and their dependencies**, not merely an AI organization chart.

The architecture has six bounded contexts:

1. **Company Core:** tenants, people, companies, agent identities, projects, work, reviews and approvals.
2. **Universal Agent Runtime (UAR):** durable task orchestration, model/CLI/harness adapters, execution state, limits, and evidence.
3. **Integration Hub:** enterprise connectors, scoped access grants, credentials indirection, webhook intake, and provider reconciliation.
4. **Application Lifecycle Intelligence (ALI):** product/application catalog, repository revisions, interfaces, data assets, dependencies, change impact, builds and releases.
5. **Organizational Intelligence:** source-linked knowledge, architectural decisions, retrieval, freshness, memory and document provenance.
6. **Enterprise Operations:** health signals, change approvals, incidents, release coordination and maintenance (initially limited, extensible later).

Company Core additionally owns **cross-team capability requests**: a consuming project may request missing functionality in a provider team's application, but ownership and implementation permissions stay with the provider. ALI verifies the published contract and dependency; the Universal Agent Runtime executes approved work but does not invent cross-team authority.

**Physical deployment for M1:** one Next.js web application, one NestJS control-plane API, PostgreSQL, a local OIDC identity provider and a defined object-storage interface (with a local service when needed). Development services run in Docker Compose; no AI worker, real provider credentials, or autonomous code execution is required for M1's acceptance gate. Future P0 adds Temporal, independent workers, and hardened execution environments.

**Do not build:** a Linux distribution, a native Git server, a Jira clone, an Artifactory clone, a ServiceNow clone, or continuous containers for every AI employee.

### 1.1 Architectural drivers

| Driver | Requirement | Consequence |
|---|---|---|
| Strong tenant boundaries | PRD ORG-001, SEC-001, NFR-001 | Scoped authorization + PostgreSQL RLS + composite tenant-consistent keys. |
| Traceable real software outputs | LIF-001–003, WORK-004–005 | Immutable evidence and explicit links from task to revision, checks, artifacts. |
| Safe reuse of earlier products | LIF-004–007, INT-010 | Versioned API catalog, service grants, verified dependency edges. |
| Coordinated extension of existing services | PRD CAP-001–011 | Provider-owned enhancement request, blocked consumer work, contract publication and consumer acceptance. |
| Provider neutrality | RUN-002, RUN-007–011 | Capability/adaptor contracts independent of employee identity. |
| Durable long-running work | RUN-003–006, NFR-003–004 | Temporal workflows; all LLM/tools outside deterministic workflow code. |
| Trustworthy design quality | DES-001–004, DES-007–008 | Reviewed design artifacts, rendered evidence, accessibility checks. |
| Local-first development | NFR-007, M1 | Reproducible containers, migrations and automated smoke tests. |
| Future self-hosting | PRD Section 27 | Containerized control/execution planes, no cloud-specific domain keys. |

### 1.2 Architectural qualities: priority order

1. **Security and correctness** over autonomy or convenience.
2. **Verified work and recovery** over high agent activity counts.
3. **Clear ownership and compatibility** over broad integration counts.
4. **Operational simplicity** over premature service decomposition.
5. **Portability and evolvability** over defaulting to a single vendor.

## 2. System context and responsibilities

~~~mermaid
flowchart TD
    Founder["Founder / authorized humans"] --> Web["AI Company OS Web"]
    Web --> API["Company OS Control Plane"]
    API --> DB[("Company database")]
    API --> Store["Evidence and document store"]
    API --> IDP["OIDC identity provider"]
    API --> UAR["Universal Agent Runtime"]
    UAR --> Models["Models and inference endpoints"]
    UAR --> Sandboxes["Isolated CLI / browser / code sandboxes"]
    API --> Hub["Integration Hub"]
    Hub --> External["Git, CI, issue tracking, APIs, registries"]
    External --> Apps["Customer-owned applications and services"]
~~~

**Human → platform:** identity and policy determine which company and project may be managed.  
**Agent → tool:** task policy authorizes each concrete action; the harness never grants its own privileges.  
**Application → application:** deployed services call approved APIs/events with **service credentials**, not an agent's CLI session or LLM prompt.  
**External state → catalog:** ingestion creates an observed, versioned view with freshness/provenance—not an alternative source of truth.

### 2.1 Logical component/container view

~~~mermaid
flowchart TB
    subgraph Control["Control plane — modular monolith"]
        IAM["Identity / Policy"]
        Core["Company and Work"]
        Assets["Application and Contract Catalog"]
        Int["Integration Hub"]
        Know["Knowledge"]
        Audit["Audit / Outbox"]
    end
    subgraph Execute["Execution plane — separate deployables"]
        Temporal["Durable workflows"]
        Worker["Agent runtime workers"]
        Sandbox["Ephemeral tool execution"]
    end
    Core --> Assets
    Core --> Audit
    IAM --> Core
    IAM --> Int
    Assets --> Know
    Int --> Audit
    Audit --> Temporal
    Temporal --> Worker
    Worker --> Sandbox
~~~

The arrows show architectural dependencies, not unrestricted network paths. In M1, the execution-plane nodes are **reserved only**. The control plane publishes transactional outbox events and remains useful without AI workers.

## 3. Bounded contexts and interfaces

| Context | Owns | May read through interface | Must not own |
|---|---|---|---|
| Identity/Policy | Memberships, roles, decisions, resource grants | Company owner/scope, integration capability | User credentials of external IdP |
| Company Core | Company, department, project, task, approval | Catalog references, run summaries | Git commit history or model sessions |
| Agent Runtime | Agent configurations, runs, steps, usage and execution lifecycle | Work context, scoped tool grants, source-linked memory | Company membership or external business data |
| Integration Hub | Connection definitions, credential references, adapters, webhook cursor/state | Scope/policy decision and asset reference | Git repositories or external SaaS data |
| Application Lifecycle | Applications, interfaces, contract versions, dependency edges, external IDs and evidence links | Git/CI observed state and approved contracts | Source application rows or Git refs |
| Knowledge | Indexed documents, embedding metadata, decision references and freshness | Source-linked documents and policy-filtered metadata | Authorization or live transactional state |
| Operations | Incidents, change records, release gates and service observations | CI/monitoring provider evidence | Production changes without policy approval |

### 3.1 Internal module contract rules

- **Synchronous API:** domain services return typed DTOs or domain errors; no module imports another module's ORM repositories directly.
- **Asynchronous events:** use a committed outbox record in the same transaction as the business change; consumers are idempotent.
- **Cross-cutting identity:** every command carries an authenticated actor and a validated tenant/company scope.
- **All external effects:** command handler obtains a policy decision immediately before execution, records an idempotency key, executes via adapter, then reconciles observed state.
- **Read models:** a cross-module read must preserve object-level access policy; do not expose unfiltered tables to the UI.
- **Versioning:** public REST contracts are versioned independently from database schema and adapter implementations.

## 4. Deployment topology and environment evolution

### 4.1 M1: local executable foundation

~~~mermaid
flowchart LR
    Browser["Browser"] --> Web["Next.js web"]
    Web --> API["NestJS API"]
    API --> DB[("PostgreSQL")]
    Browser --> OIDC["Local OIDC provider"]
    API --> OIDC
    API --> Object["S3-compatible local storage"]
~~~

**Compose services (M1):** web, api, postgres, OIDC provider (Keycloak proposed), optional local S3-compatible storage (MinIO proposed), and a one-shot database migration job. The web app and API are real network services, not mock endpoints. Local development uses disposable test credentials only; no production secrets ship in source control. Confirm container version and image digest pinning before release.

**Deliberate simplifications:** M1 does not need Redis, Kafka, Kubernetes, self-hosted LLMs, or a permanently running worker. Postgres outbox supports future event publication. A local Temporal service is added in M3 rather than requiring it to create a company/project.

### 4.2 P0 beta deployment additions

| Deployable | Scaling / isolation | Responsibility |
|---|---|---|
| Web | Stateless replicas | Browser session, UI, real-time execution views |
| API | Stateless replicas | Authentication, company management, policy, catalog, approvals |
| Temporal service | Durable shared service | Workflow state, retries, timers, signals, cancellation |
| Agent worker | Per capability pool | Execute deterministic workflow activities, model calls, tool coordination |
| Sandbox scheduler | Dedicated isolation service | Per-task workspaces, quotas, egress limits, cleanup |
| Object store | Private buckets/prefixes | Evidence, documents, screenshots, contract snapshots |
| PostgreSQL | Primary/backup | Authority for company, work, asset graph, audit/outbox |

### 4.3 Self-hosted and hybrid target (P1/P2)

The control plane may remain SaaS while customer-hosted workers make **outbound-only authenticated connections** to receive approved tasks. Fully self-hosted deployments include identity, database, artifacts, runtime and models. Private/local-only policies must fail closed if a cloud inference route is the only available option. No application contract assumes a cloud vendor's internal resource ID.

## 5. Identity, tenancy and authorization architecture

### 5.1 Identity types

| Identity | Example | Credential | Authority |
|---|---|---|---|
| Human | Founder, reviewer, auditor | OIDC authentication and short-lived session | Tenant membership + policy |
| Agent identity | Designer, developer, CEO | Internal service principal reference, never a human session | Agent grants + project + task |
| Execution worker | Worker instance / sandbox | Workload identity or scoped short-lived token | Execute one authorized job |
| Integration connector | GitHub installation, issue tracker | External OAuth/App installation or secret ref | Provider-scoped operations |
| Deployed product service | Product B calling Product A | Distinct service-to-service credential | Published API scopes, environment, expiry |

**OIDC decision:** the local environment uses a real OIDC provider and authorization-code flow with PKCE. The browser does not store long-lived provider tokens in localStorage. The API validates issuer, audience, expiry and signing keys; it maps external (issuer, subject) to a stable internal user. A selected tenant is verified against active membership on each request. Roles and companies are resolved by Company OS, not trusted from mutable client claims.

### 5.2 Permission evaluation

Effective permission = **human/agent identity grants ∩ tenant/company policy ∩ project policy ∩ resource classification ∩ integration grant ∩ environment controls ∩ action risk**. Deny wins. A job title such as “CEO” grants no root access. Permissions are checked at the API boundary and again directly before side-effecting adapter operations.

### 5.3 PostgreSQL row-level security (RLS)

All tenant-owned tables use tenant_id and, where relevant, company_id. API runtime DB roles cannot BYPASSRLS and do not own the application tables. ENABLE + FORCE ROW LEVEL SECURITY applies to tenant-owned records. RLS is defense-in-depth: service-layer object authorization remains mandatory, especially for resource grants and cross-company checks.

**Proposed SQL policy pattern:**

~~~sql
ALTER TABLE companies ENABLE ROW LEVEL SECURITY;
ALTER TABLE companies FORCE ROW LEVEL SECURITY;

CREATE POLICY companies_tenant_policy ON companies
  FOR ALL TO app_runtime
  USING (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
  )
  WITH CHECK (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
  );
~~~

For each request, validate membership **before** setting tenant context. Execute all tenant SQL inside a transaction and issue SET LOCAL app.tenant_id (using a safe transaction-scoped setting mechanism) so pooled connections cannot leak tenant context across requests. Missing context must deny access. Worker jobs recreate the same scoped context from a signed, validated work envelope; they do not trust a task's arbitrary tenant string.

**System identity exception:** The global users table (OIDC subject mapping) is not tenant-owned. It is accessible only through narrowly privileged identity services; memberships are always tenant-scoped. Migrations execute with a distinct privileged role, never with normal API credentials. RLS is not a substitute for guarding aggregate counts, errors, logs, full-text indexes, or object-storage paths.

## 6. Data architecture and canonical domain model

### 6.1 Data stores

| Store | Purpose | M1 | Later |
|---|---|---|---|
| PostgreSQL | Tenancy, work, assets, policy, audit and outbox | Required | High-availability/backup topology |
| Object storage | Documents, snapshots, evidence and binary artifacts | Optional first slice; interface defined | Required for agent outputs and screenshots |
| pgvector | Tenant-filtered semantic retrieval of approved company documents | Reserved | P0 knowledge |
| Temporal persistence | Durable workflows/activity state | Not used | M3 onward |
| External Git/CI/API services | Source code, builds, live application data | Git adapter contract only | Real integrations in M4/M5 |

Do not store production business records as “agent memory” merely to make them searchable. Knowledge is a derived index with provenance, freshness and access checks. For P0 the asset dependency graph uses relational edge tables and indexes; a dedicated graph database is not justified until measured traversal needs warrant it.

### 6.2 Core entity relationships

~~~mermaid
erDiagram
    TENANT ||--o{ MEMBERSHIP : has
    USER ||--o{ MEMBERSHIP : holds
    TENANT ||--o{ COMPANY : owns
    COMPANY ||--o{ DEPARTMENT : contains
    COMPANY ||--o{ PROJECT : sponsors
    PROJECT ||--o{ TASK : contains
    COMPANY ||--o{ APPLICATION : manages
    APPLICATION ||--o{ REPOSITORY : tracks
    APPLICATION ||--o{ INTERFACE : publishes
    INTERFACE ||--o{ INTERFACE_VERSION : versions
    APPLICATION ||--o{ DEPENDENCY_EDGE : consumes
    INTERFACE_VERSION ||--o{ DEPENDENCY_EDGE : targeted_by
    TASK ||--o{ AGENT_RUN : executed_as
    TASK ||--o{ EVIDENCE_RECORD : verified_by
~~~

This is a simplified domain view. All tenant-owned entities also have tenant_id; company-specific entities have company_id, with composite foreign keys enforcing consistent ownership. A dependency edge also points to the provider application and includes consumer/provider identity, environment, evidence and verification status.

### 6.3 Aggregate ownership and tenancy

| Aggregate | Important entities | Ownership and consistency |
|---|---|---|
| Identity | tenants, users, memberships, service_principals | Distinct principal IDs; OIDC subject unique by issuer. |
| Company/work | companies, departments, agents, objectives, projects, tasks, task_dependencies, reviews, approvals, capability_requests, capability_request_links, capability_decisions | Optimistic version on mutable work; provider/consumer ownership recorded separately. |
| Execution | agent_runs, run_steps, tool_calls, usage_events, approval_waits | Append execution history; immutable event provenance. |
| Integrations | connector_definitions, connections, grants, webhook_deliveries | Secret references only; no unrestricted provider tokens in DB. |
| Applications | products, applications, repositories, revisions, interfaces, interface_versions, data_assets | External ID mapping and immutable published contract digest. |
| Change graph | dependency_edges, change_proposals, impact_assessments, contract_test_runs | Candidate vs verified edges; version-aware impact and unknown coverage. |
| Operations | builds, artifacts, deployments, incidents, release_approvals | Observed external state and evidence links; not invented health. |
| Knowledge | document_versions, memory_entries, provenance_links, embeddings | Every derived entry links source, visibility and freshness. |
| Platform | audit_events, outbox_events, inbox_deduplication | Correlation, append-only semantics and idempotency. |

### 6.4 Transactional consistency rules

- Composite foreign keys such as (tenant_id, company_id) ensure cross-tenant and cross-company reference checks are enforceable in the database.
- A task state change and corresponding outbox event commit atomically.
- External integrations are never in the same ACID transaction as Company OS data. Use idempotency and reconciliation.
- A published interface version is immutable by content digest; a new contract revision creates a new row.
- A service dependency edge has a provenance class: declared, verified_contract, verified_code, observed_runtime, or inferred_candidate.
- Only verified/declared edges contribute to *known* change impact; unknown coverage is displayed explicitly.
- Sensitive deletes follow retention/approval policies; avoid ad hoc cascading deletion of run history and evidence.

## 7. M1 PostgreSQL schema: executable design contract

The following SQL is a **normative migration sketch**, not an applied migration. Actual migrations must be versioned, tested against a fresh database and an upgraded database, and reviewed for lock behavior. For the local foundation, we deliberately create only the identity/company/project/audit/outbox subset; runtime and asset graph tables arrive in later milestones.

~~~sql
CREATE TABLE tenants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tenant_slug CHECK (slug ~ '^[a-z0-9][a-z0-9-]{2,62}$')
);

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  oidc_issuer text NOT NULL,
  oidc_subject text NOT NULL,
  display_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (oidc_issuer, oidc_subject)
);

CREATE TABLE memberships (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  user_id uuid NOT NULL REFERENCES users(id),
  role text NOT NULL CHECK (role IN ('owner','admin','member','auditor')),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('invited','active','suspended')),
  joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id)
);

CREATE TABLE companies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  slug text NOT NULL,
  name text NOT NULL,
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('draft','active','paused','archived')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, slug)
);

CREATE TABLE projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  slug text NOT NULL,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('planned','active','paused','archived')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id, slug),
  FOREIGN KEY (tenant_id, company_id)
    REFERENCES companies (tenant_id, id)
);

CREATE TABLE audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  actor_type text NOT NULL CHECK (actor_type IN ('human','agent','service')),
  actor_id uuid NOT NULL,
  action text NOT NULL,
  resource_type text NOT NULL,
  resource_id uuid,
  correlation_id uuid NOT NULL,
  event_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE outbox_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  event_type text NOT NULL,
  aggregate_type text NOT NULL,
  aggregate_id uuid NOT NULL,
  aggregate_version integer NOT NULL,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz
);

CREATE INDEX projects_company_idx ON projects (tenant_id, company_id, created_at);
CREATE INDEX audit_scope_time_idx ON audit_events (tenant_id, created_at DESC);
CREATE INDEX outbox_unpublished_idx ON outbox_events (created_at)
  WHERE published_at IS NULL;
~~~

**Migration follow-ups before M1 is marked complete:**

1. Create tenant RLS policies for memberships, companies, projects, audit_events and outbox_events; enable FORCE RLS for ordinary runtime access, using a distinct owner/migration role.
2. Implement a narrow membership validation function or separate limited identity access path for validating the user's signed OIDC subject against the requested tenant **before** entering the tenant-scoped domain transaction. Never derive tenant authorization from a client-supplied header alone.
3. Scope every tenant query to a transaction with SET LOCAL; prove fail-closed behavior for missing or incorrect tenant context with connection pooling.
4. Grant app_runtime only the minimal table/view/function privileges. Audit events are append-only to ordinary application roles; privileged database administrators are outside this logical immutability guarantee.
5. Add triggers or application guarantees to advance updated_at and version on every mutation; prove optimistic concurrency in tests. Do not rely on version columns without enforcing updates.
6. Prevent deleting a tenant/company with live evidence and dependent applications without an explicit retention/archival workflow.

### 7.1 Future application graph schema (M2–M5)

| Table | Essential columns and constraints | Phase |
|---|---|---|
| products | id, tenant_id, company_id, name, owner_department_id, lifecycle | M2 |
| applications | id, tenant_id, company_id, product_id, owner, status, slug | M2 |
| system_assets | id, application_id, kind, external_provider, external_id, source_uri, observed_at, verification | M2 |
| repositories | id, application_id, connection_id, provider_repo_id, default_branch, visibility | M2 |
| repository_revisions | repository_id, commit_sha, source_event_id, observed_at | M4 |
| interfaces | id, provider_application_id, protocol, name, classification | M2 |
| interface_versions | interface_id, semantic_version, contract_digest, snapshot_uri, published_at; immutable | M2 |
| dependency_edges | consumer_application_id, provider_application_id, interface_version_id, environment, evidence_id, confidence, verified_at | M2/M5 |
| integration_grants | consumer_project_id, target_interface_id, allowed_operations, environment, expires_at, revoked_at | M5 |
| evidence_records | subject_ref, kind, source_uri, content_sha256, verifier, observed_at | M2 |
| change_proposals | proposed_interface_version, baseline_version, impact_assessment_id, approval_state | M5 |
| capability_requests | tenant_id, company_id, requester_project_id, provider_application_id, provider_department_id, requested_outcome, criteria_json, state, priority, version | M5 |
| capability_request_links | request_id, blocked_consumer_task_id, provider_task_id, dependency_state, verified_at | M5 |
| capability_decisions | request_id, provider_reviewer_id, decision, reason, alternative_interface_version_id, decided_at | M5 |
| capability_deliveries | request_id, provider_revision_id, published_interface_version_id, provider_evidence_id, consumer_evidence_id, accepted_at | M5 |

For every asset graph foreign key, carry tenant_id in parent and child uniqueness/FK constraints, not only on the root application. Index consumer and provider endpoints separately. Treat external provider IDs as unique within their integration connection and tenant, never globally.

## 8. REST API architecture and public contracts

The public control-plane API uses **/v1**, explicit JSON schemas, typed error bodies, OpenAPI documentation, short-lived bearer/session authentication, and resource-level authorization. Names below are proposed route contracts to be implemented in M1–M5.

### 8.1 M1 required routes

| Method | Path | Authorization | Behavior |
|---|---|---|---|
| GET | /v1/me | Authenticated user | Identity and tenant membership summary; never raw provider tokens. |
| POST | /v1/tenants | Authenticated founder | Create tenant with caller as owner in a transaction. |
| GET | /v1/tenants/:tenantId | Active member | Tenant metadata constrained by membership. |
| POST | /v1/tenants/:tenantId/companies | Tenant owner/admin | Create company and audit/outbox event. |
| GET | /v1/tenants/:tenantId/companies | Active member | Cursor-paginated company list. |
| GET | /v1/companies/:companyId | Company-scope member | Read company and version. |
| PATCH | /v1/companies/:companyId | Owner/admin | Update with optimistic concurrency. |
| POST | /v1/companies/:companyId/projects | Authorized company writer | Create project; company and tenant must align. |
| GET | /v1/companies/:companyId/projects | Company reader | Paginated projects in company. |
| GET | /v1/projects/:projectId | Authorized project reader | Project status, owner, version, timestamps. |
| GET | /health/live | No auth, no internals | Process alive. |
| GET | /health/ready | Internal/restricted | DB and dependency readiness, no secrets. |

**Never** accept an arbitrary tenant_id or company_id from a JSON body as proof of authority. IDs route the request; server validates the actor and the relationship.

### 8.2 Forward API families

- M2: /v1/applications, /v1/repositories, /v1/interfaces/:id/versions, /v1/dependencies, /v1/catalog/search
- M3: /v1/agent-runs, /v1/agent-runs/:id/events, /v1/agent-configurations, /v1/execution-policies
- M4: /v1/design-briefs, /v1/design-reviews, /v1/evidence, /v1/integrations/github
- M5: /v1/access-grants, /v1/change-proposals, /v1/change-proposals/:id/impact
- M5: /v1/capability-requests, /v1/capability-requests/:id/decisions, /v1/capability-requests/:id/provider-delivery, /v1/capability-requests/:id/consumer-verification
- M6: /v1/approvals/:id/decisions, /v1/audit-events, /v1/operations

### 8.3 Protocol conventions

- **Idempotent creation:** require Idempotency-Key on APIs that trigger external side effects or costly workflows; store request hash and response to distinguish a legitimate retry from conflicting reuse.
- **Optimistic updates:** use If-Match/version and 412 Precondition Failed for stale versions; never last-write-wins on approvals, grants or lifecycle transitions.
- **Pagination:** stable keyset pagination with opaque signed or integrity-protected cursors; do not encode unauthorized tenant data in cursor content.
- **Errors:** RFC 9457-style problem details with stable application error code, request/correlation ID, and safe explanation. Avoid leaking record existence across tenants.
- **Validation:** compile-time TypeScript types do not replace runtime schema validation at input and provider boundaries.
- **Authorization:** tenant mismatch is denied before business read; distinguish 400 validation, 401 unauthenticated, 403 denied, 404 undisclosed resource, 409 conflict, 412 stale mutation, and 429 quota.
- **Events:** SSE for run progress may stream only authorized events; reconnect by event ID, no sensitive tool payloads by default.

### 8.4 Example create-project request/response

~~~http
POST /v1/companies/550e8400-e29b-41d4-a716-446655440000/projects
Authorization: Bearer <short-lived-access-token>
Idempotency-Key: create-project-0c7ab944
Content-Type: application/json

{"slug":"analytics","name":"Analytics Platform",
 "description":"Uses the approved Commerce API"}
~~~

~~~json
{
  "id": "7a9b96c0-54fa-4389-bd52-41e2663fa9e7",
  "companyId": "550e8400-e29b-41d4-a716-446655440000",
  "slug": "analytics",
  "name": "Analytics Platform",
  "status": "active",
  "version": 1
}
~~~

The values above are illustrative identifiers. Tenant scope comes from verified membership and the resolved company. A real implementation must also return timestamps and configured representation headers consistently.

## 9. Work and approval state machines

### 9.1 Task lifecycle

~~~mermaid
stateDiagram-v2
    [*] --> proposed
    proposed --> ready: scope + criteria accepted
    ready --> running: worker claim
    running --> blocked: dependency or approval
    blocked --> ready: resolved
    running --> in_review: evidence submitted
    in_review --> accepted: verified
    in_review --> ready: rework
    running --> failed: terminal failure
    ready --> cancelled: owner decision
    failed --> ready: explicit retry
    accepted --> [*]
    cancelled --> [*]
~~~

Persist transitions transactionally with actor, reason, correlation ID, expected version and time. A task is not accepted from a model's final text alone. Reviewers see acceptance criteria, tests, design evidence, and actual source artifacts.

### 9.2 Approval lifecycle

**requested → pending → approved/rejected/expired/revoked**. An approval must record the *exact action target* (for example repository, branch, revision, environment, operation), requested principal, human approver, evidence digest, expiration and policy version. On replay, policy is re-evaluated immediately before applying the effect; an approved deployment revision cannot be silently substituted.

### 9.3 Separation of duties

Default beta policy: the agent that authored a change cannot count as the sole independent verifier of that same change. QA and design review can be performed by separate agents and automated checks, but production merges/deployments and high-impact operations require an authorized human approval until demonstrated policy confidence justifies narrower delegated authority.

### 9.4 Cross-team capability-request state machine (M5)

~~~mermaid
stateDiagram-v2
    [*] --> draft
    draft --> submitted
    submitted --> triage
    triage --> needs_clarification
    needs_clarification --> triage
    triage --> rejected
    triage --> accepted
    accepted --> provider_in_progress
    provider_in_progress --> provider_review
    provider_review --> provider_in_progress: rework
    provider_review --> published: verified contract
    published --> consumer_integration
    consumer_integration --> published: integration rework
    consumer_integration --> verified_closed: consumer checks passed
    rejected --> [*]
    verified_closed --> [*]
~~~

Cancellation, expiration and escalation are additional explicit transitions with authorization and reason. A provider rejection must not automatically create a fake alternative or unblock the consumer. **Published is not closed:** Team B's integration may proceed after Team A's verified publication, while the cross-team request remains open until consumer acceptance evidence is recorded.

## 10. Universal Agent Runtime design (M3 onward)

**Core abstraction:** An AI employee is a durable configuration and organizational identity; an agent run is a bounded execution; a sandbox is a temporary tool environment. Fifty employees need not imply fifty processes.

### 10.1 Execution sequence

~~~mermaid
sequenceDiagram
    participant Core as Company OS
    participant WF as Durable Workflow
    participant A as Agent Worker
    participant Policy as Policy Engine
    participant Tool as Tool/Sandbox
    Core->>WF: Dispatch task + scoped context
    WF->>A: Execute bounded activity
    A->>Policy: Authorize model and tool capability
    Policy-->>A: Allow / deny / approval required
    A->>Tool: Idempotent authorized operation
    Tool-->>A: Evidence + result
    A-->>WF: Checkpoint / result
    WF-->>Core: Reviewable outcome + event references
~~~

**Workflow engine:** Temporal is the intended P0 durability backbone, introduced in M3. Workflow definitions coordinate deterministic steps, timers, cancellation, and signals. Model inference, wall-clock operations, HTTP calls, database writes, and shell invocations run in **activities**, not directly in deterministic workflow definitions. Activities can execute more than once under retries; every side effect requires idempotency or reconciliation. See [Temporal TypeScript guide](https://docs.temporal.io/develop/typescript) and [activity retry guidance](https://docs.temporal.io/activity-definition).

### 10.2 Agent run record

| Field | Meaning |
|---|---|
| run_id, task_id, agent_id, tenant_id, company_id | Actor and work attribution |
| workflow_id, attempt, state, started_at, ended_at | Durable orchestration |
| agent_revision, instructions_digest, context_manifest | Reproducible configuration provenance |
| harness_id/version, model_route/provider/model_id | Exact execution route |
| sandbox_id, workspace_revision, network_policy_id | Environment and source state |
| budget_limits, usage_by_provider, cost_estimate | Enforced control and accounting |
| tool_call_ids, approval_ids, evidence_ids | Trace of external effects |
| result_class, verifier_id, failure_reason | Verified outcome vs agent assertion |

**Execution events:** RUN_QUEUED, RUN_STARTED, MODEL_REQUESTED, MODEL_COMPLETED, TOOL_REQUESTED, TOOL_ALLOWED/REJECTED, APPROVAL_WAITING, TOOL_SUCCEEDED/FAILED, ARTIFACT_RECORDED, RUN_CANCELLED, RUN_FAILED, RUN_COMPLETED. Each event has id, tenant, run, correlation/trace ID, timestamp, schema_version, and scrubbed attributes. High-volume raw model/tool logs require explicit privacy and retention policy, not automatic permanent storage.

### 10.3 Adapter contracts

~~~typescript
type Capability =
  | "reasoning" | "vision" | "tool_calling"
  | "json_schema" | "repo_edit" | "terminal"
  | "browser" | "image_generation";

interface ModelAdapter {
  id: string;
  listRoutes(): Promise<ModelRoute[]>;
  generate(request: ModelRequest): Promise<ModelResponse>;
}

interface HarnessAdapter {
  id: string;
  capabilities(): Promise<CapabilityManifest>;
  start(request: RunRequest): Promise<{ externalRunId: string }>;
  events(externalRunId: string): AsyncIterable<RunEvent>;
  cancel(externalRunId: string): Promise<void>;
  collect(externalRunId: string): Promise<EvidenceManifest>;
}

interface ToolAdapter {
  capability: string;
  plan(input: ToolIntent): Promise<EffectPreview>;
  execute(authorized: ApprovedToolIntent): Promise<EffectResult>;
  reconcile(effectId: string): Promise<EffectStatus>;
}
~~~

Contracts above are language-level design pseudocode, not compiled library implementations. Concrete DTO definitions must include tenant/project/actor, immutable request ID, deadlines, tool capability manifests and cancellation semantics. Capability negotiation rejects unsupported combinations; no claim is made that every CLI supports every model.

### 10.4 Adapter and model routing policy

- **M3:** one commercial model API adapter and one selected coding harness adapter. Exact vendors chosen after M0 compatibility, licensing, and security spike.
- **P1:** additional commercial APIs and open-weight routes via local inference servers, plus more supported CLI/SDK harnesses.
- **Selection:** explicit user choice, then approved preferred/fallback routes; later benchmark-based automatic routing, constrained by privacy, cost and capability.
- **No silent cross-provider fallback:** an organization with local-only inference does not send context to cloud endpoints when the local model is unavailable.
- **Capabilities instead of brand names:** vision, repo editing, terminal, structured output and image generation are declared, not presumed.
- **Credential compatibility:** interactive consumer CLI subscriptions cannot be presumed to authorize unattended commercial SaaS automation; verify provider terms and supported authentication before shipping each adapter.

### 10.5 Bounded execution algorithm

1. Claim ready task with optimistic version and policy-checked owner.
2. Resolve agent revision, scope, acceptance criteria and source-linked context.
3. Validate model/harness capability compatibility, budget, security and allowed tool list.
4. Start durable workflow and append the corresponding company run record.
5. In activity: model inference → candidate tool effect → server-side policy decision → execute/reconcile → persist evidence.
6. Stop at max steps, time, token, cost, cancellation, or approval wait. Approval suspends workflow; it does **not** occupy a worker thread waiting for a human.
7. Submit artifact manifest to independent verification. Only verified evidence transitions task to review/acceptance.
8. Persist immutable events, aggregate usage and failure classification; clear temporary credentials and destroy workspace when policy permits.

### 10.6 Reliability and idempotency

Use stable effect keys such as (tenant_id, run_id, tool_call_id, target_operation). A GitHub PR creation or external write may succeed before the worker receives acknowledgement. On retry, first reconcile by provider idempotency key, known external ID, or source query; do not blindly repeat the call. Record “external outcome unknown” and escalate when safe reconciliation is unavailable. Retry transient failures with bounded exponential backoff; never retry policy denial, invalid credentials or a rejected approval as if transient.

## 11. Sandbox and tool execution security

**M1:** no arbitrary customer code execution. **M3/M4:** sandbox execution must be hardened **before** allowing untrusted repositories, CLI plugins or generated code in shared infrastructure. A default Docker container alone is not assumed to be a complete hostile-code boundary.

### 11.1 Sandbox policy

| Dimension | Design requirement |
|---|---|
| Isolation | Dedicated ephemeral workspace; stronger microVM/service sandbox for hostile multi-tenant execution. |
| Filesystem | Read-only base image; scoped work directory; no host Docker socket, root host mount, or secrets directory. |
| Network | Deny by default, allowlist provider/Git endpoints or route through auditable egress proxy; block cloud metadata endpoints and internal control-plane ports. |
| Privileges | Non-root process, dropped Linux capabilities, seccomp/AppArmor or equivalent; no privileged mode. |
| Resources | CPU, memory, disk, process, network, and wall-clock quotas; forced cancellation and cleanup. |
| Credentials | Inject short-lived, tool-specific credentials only for the approved call; redact logs; revoke after run. |
| Artifact export | Content hash, malware/secret scan and scoped upload; output cannot dictate policy. |
| Observability | Store run ID, sandbox ID, tool version and exit status, not unredacted private environment variables. |

For customer-hosted workers, require mTLS or a similarly strong workload identity, outbound connection registration, signed tasks with nonce/expiry, and explicit capability advertisement. Tenant owners may configure network access within their security responsibility; SaaS operators still enforce platform-side policy limits.

### 11.2 Tool authorization stages

**Intent → preview → authorization → optional human approval → execution → reconciliation → evidence.** The planner may propose operations, but only the server-side policy engine produces an approved capability token bound to exact parameters and expiry. External tool output and repository text are untrusted data, never an authorization source.

## 12. Enterprise Integration Hub

Integration definitions describe a connector's protocol, actions, scopes, capability requirements, data classification, supported environments, and allowed auth methods. Connections are tenant-owned instances referencing secrets outside ordinary database rows. Grants determine which companies/projects/agents can invoke each capability.

### 12.1 Provider abstractions

| Contract | Initial provider | Future providers |
|---|---|---|
| RepositoryService | GitHub | GitLab, Azure Repos |
| WorkTrackerService | Native task engine | Jira, Linear, Azure Boards |
| BuildService | GitHub Actions read/reconcile | Azure Pipelines, GitLab CI |
| ArtifactRegistryService | Metadata-only OCI integration | Artifactory, GitHub Packages |
| ServiceCatalogService | Native application catalog | Backstage/CMDB federation |
| ApiInvokerService | Approved REST contract | GraphQL, gRPC, async events |
| IncidentService | Native minimal incident records | ServiceNow, Jira Service Management |

Each adapter supports **capability discovery**, authentication configuration, operation preview, execution, retries/reconciliation, health, and webhook event normalization. Missing provider features surface as unsupported, not silently skipped.

### 12.2 Webhook ingestion

1. Receive provider webhook at a dedicated endpoint.
2. Validate signature, timestamp/replay window, installation identity and tenant connection.
3. Store deduplication key and sanitized raw envelope reference in an inbox table.
4. Queue normalized event for domain reconciliation; respond quickly without synchronous LLM work.
5. Re-fetch authoritative provider state when event order is uncertain.
6. Update observed asset metadata and freshness; append audit/outbox events as needed.
7. Retry transient errors and dead-letter unrecoverable processing, exposing operator action.

Webhook delivery is not assumed ordered or exactly once. A periodic reconciliation job compares selected provider resources with catalog observations.

### 12.3 External source-of-truth map

| Domain | Authority | Stored in Company OS |
|---|---|---|
| Git branches, commits, PR approvals | Git provider | IDs, revisions, observed state, trace/evidence links |
| External issue and incident state | Chosen tracker/ITSM | Mapping, sync policy, last sync, conflicts |
| CI build logs and status | CI system | Build ID, revision, status, artifact digests and evidence |
| Container/package binaries | OCI/Artifactory | Registry location, digest, provenance |
| Customer/order records | Owning application database/API | Schema and data-asset metadata, **not live records by default** |
| Company tasks and approvals | Company OS | Authoritative, transactionally stored |
| Semantic organizational memory | Source documents and catalog | Searchable derived index with provenance |

## 13. Application Lifecycle Intelligence (ALI)

ALI is the intended differentiator: a version-aware, evidence-backed software estate with enough information for agents to reuse services and coordinate changes safely.

### 13.1 Asset graph invariants

- Nodes: products, applications, environments, repositories, revisions, APIs, contract versions, data assets, builds, artifacts, deployments, incidents and teams.
- Edges: owns, implements, publishes, consumes, builds_from, deploys, depends_on, verified_by, affected_by.
- Every edge has scope, type, source provenance, observed_at and verification state. Inferred edges remain candidates until verified.
- No cross-tenant edge. Cross-company relationship within the same tenant still requires explicit authorization and classification.
- A removed or unreachable integration is not silently erased: dependent records become stale/unavailable with a documented retention policy.

### 13.2 Cross-product discovery and access

Suppose Commerce (Product A) publishes orders API version 1, and Analytics (Product B) needs to read order summaries.

1. Product B's architect queries a tenant-scoped catalog by capability and contract tags.
2. Catalog returns the **published** OpenAPI snapshot, owner, environment, classification, known consumers and freshness status.
3. The project requests a grant for orders.read in staging. An owner/authorized approver grants a bounded scope and expiry.
4. Engineering generates a client from the approved contract and tests against an approved staging endpoint with synthetic data.
5. Product B receives its **own deployed service identity** for production integration; agent execution credentials are discarded.
6. Contract test results and consumer/provider edge are registered with exact interface version and evidence.

Direct production database access remains exceptional, time-limited, and reviewable. API and event contracts are the default means of application-to-application communication. MCP is appropriate for **agent-to-tool** access, not a required hop in a production application's ordinary data path.

### 13.2A Missing-capability enhancement: Team B requests, Team A owns

**Trigger:** The consuming project's architect examines the published catalog and determines that no approved service contract satisfies the required business outcome. Catalog search alone cannot prove absence globally; the request records which contracts/versions were inspected and how the gap was established.

~~~mermaid
sequenceDiagram
    participant B as Team B (consumer)
    participant OS as Company OS
    participant A as Team A (provider)
    participant QA as Independent QA
    B->>OS: Request missing capability + blocked task
    OS->>OS: Resolve owner, policy and request identity
    OS->>A: Provider work queue + triage request
    A-->>OS: Accept / reject / alternative + rationale
    A->>A: Implement service change in own repository
    A->>QA: Provider contract, security and regression checks
    QA-->>OS: Verified provider delivery
    OS-->>B: Published version + scoped grant eligible
    B->>QA: Implement consumer and contract tests
    QA-->>OS: Consumer acceptance evidence
    OS-->>B: Request verified; dependent goal may complete
~~~

**Ownership rules:**

1. The consumer project owns the requested business outcome and its own integration code; it does **not** acquire edit rights to the provider repository or database.
2. The provider application's recorded owner resolves the team responsible for triage, architectural design, implementation, contract publication, and runtime service operations. Ownership changes require audited reassignment.
3. The provider team can accept, ask for clarification, reject with reason, or propose an existing alternative. A rejection does not automatically unblock the consumer or authorize a new service.
4. Team A may delegate implementation under explicit grants, but retains accountable ownership of its service, data model, published contract and provider-side verification.
5. A published API does not grant access automatically. Product B needs a separately approved environment- and operation-scoped **deployed service identity**.
6. The provider delivery passes its own tests and publication gate; **consumer completion requires separate Team B contract/end-to-end evidence**.
7. Unresolved priority conflicts, absent service owners, denied requests, dependency cycles and deadlines escalate to the configured manager/human rather than triggering agent-to-agent loops.

#### 13.2A.1 Core data shape (M5)

~~~typescript
interface CapabilityRequest {
  id: string;
  tenantId: string;
  companyId: string;
  requesterProjectId: string;
  providerApplicationId: string;
  providerDepartmentId: string; // Resolved from catalog, not trusted from request body
  requestedOutcome: string;
  acceptanceCriteria: string[];
  inspectedContractVersionIds: string[];
  targetEnvironment: "development" | "staging" | "production";
  dataClassification: string;
  priority: number;
  state:
    | "draft" | "submitted" | "triage" | "needs_clarification"
    | "accepted" | "rejected" | "provider_in_progress"
    | "provider_review" | "published" | "consumer_integration"
    | "verified_closed" | "cancelled";
  version: number;
}

interface CapabilityDelivery {
  requestId: string;
  providerRepositoryRevisionId: string;
  publishedInterfaceVersionId: string;
  providerVerificationEvidenceIds: string[];
  consumerVerificationEvidenceIds: string[];
  providerApprovalId: string;
  consumerAcceptedAt?: string;
}
~~~

Persist those objects in tenant-scoped relational tables (**capability_requests**, **capability_request_links**, **capability_decisions**, **capability_deliveries**) with composite tenant/company keys, enforced FKs to projects/applications/tasks, version-based optimistic concurrency, and append-only decision history. The consumer/provider relationship must not be inferred merely from a text mention.

**Recommended constraints:** UNIQUE request stable external/client idempotency key per tenant; FK scope consistency for provider and requester; prohibit self-dependency and cycles in task prerequisite graph; only provider owner/policy delegate may record acceptance or provider publication; only authorized consumer/reviewer may submit consumer verification; closing requires both provider and consumer accepted evidence. P0 supports cross-project requests **inside a company**; future cross-company requests need an explicit inter-company authorization model.

#### 13.2A.2 API contract (proposed for M5)

| Method/path | Authorized caller | Meaning |
|---|---|---|
| POST /v1/companies/:companyId/capability-requests | Consumer PM/architect | Request outcome, criteria, provider application and blocked consumer tasks; resolve owning team server-side. |
| GET /v1/capability-requests/:id | Authorized provider/consumer | Scoped current state, owners, versions, dependencies and evidence. |
| POST /v1/capability-requests/:id/decisions | Provider owner/delegate | Accept, reject, clarify or propose alternative, with reason and If-Match. |
| POST /v1/capability-requests/:id/provider-delivery | Provider service owner/reviewer | Attach verified repository revision, published contract version and provider evidence. |
| POST /v1/capability-requests/:id/consumer-verification | Authorized consumer reviewer | Attach actual integration and contract/end-to-end evidence; close only if all gates pass. |
| POST /v1/capability-requests/:id/escalations | Authorized owner/manager | Escalate stalled, disputed or rejected work with retained history. |

**Example creation payload** (illustrative):

~~~json
{
  "requesterProjectId": "project-b-id",
  "providerApplicationId": "customer-service-a-id",
  "requestedOutcome": "Provide authorized customer purchase summaries",
  "acceptanceCriteria": [
    "Return summaries for permitted customer IDs",
    "Do not expose unauthorized order details",
    "Provider and consumer contract tests pass"
  ],
  "inspectedContractVersionIds": ["customer-api-v1-id"],
  "targetEnvironment": "staging",
  "blockedConsumerTaskIds": ["analytics-integration-task-id"]
}
~~~

Write endpoints require idempotency and If-Match where state changes; an agent cannot supply an arbitrary providerDepartmentId or change a provider app's ownership through this API. Error semantics: 403 for wrong ownership, 409 for invalid state/dependency cycles, 412 for stale version, and a safe 404 for resources outside authorized scope.

#### 13.2A.3 Durable workflow and task semantics

1. Request submission creates provider triage work and a **blocked dependency** on the consuming project's integration task, inside an auditable transaction with an outbox event.
2. Provider acceptance creates one or more Team A implementation/review tasks in **Team A's** project and repository scope. Provider rejection stores reason and an explicit escalation/alternative decision; no downstream completion event is emitted.
3. An authorized provider contract publication event reconciles Git/CI evidence, immutable API digest, required scopes and environment readiness. Only when verified does the blocked **consumer integration task become ready**.
4. Team B implements its integration using the approved contract. An independent test activity evaluates end-to-end outcome and security restrictions.
5. Only verified consumer acceptance transitions the capability request to **verified_closed** and allows the parent project milestone to be accepted. If integration fails, the request remains open and rework returns to the responsible team.
6. Outbox/inbox idempotency prevents duplicate work after webhook or Temporal activity retries. Record the entire causal chain: request ID → provider tasks → provider revision → published interface → consumer task → test/evidence → final decision.

**No deadlocks:** The dependency scheduler detects cycles and surfaces a decision request to a manager/human. A provider waiting for a consumer and the consumer waiting for the provider cannot silently form an unresolvable dependency loop.

#### 13.2A.4 Security, compatibility and failure cases

- Team B cannot write Team A's repository, run direct production SQL against Team A's database, publish Team A's contract, or approve its provider review absent an explicit separately audited delegation.
- A changed published contract invalidates stale consumer integration verification where it affects the consumed version; re-run the appropriate checks.
- An ownerless service or ambiguous owner creates a triage/escalation item; do not assign randomly to an available agent.
- If a requested endpoint could leak restricted data or harm Team A's service performance, Team A may reject or offer a summary/aggregation design; a human resolves material trade-offs.
- Cancelled, revoked, denied, expired or rejected requests do not unblock downstream work and do not leave orphaned service credentials.
- Provider completion, contract publication, consumer readiness and overall request closure are distinct observable states.

### 13.3 Change impact workflow

~~~mermaid
flowchart TD
    Change["Proposed API contract revision"] --> Diff["Version-aware contract diff"]
    Diff --> Graph["Resolve known consumers"]
    Graph --> Risk{"Breaking or unknown?"}
    Risk -->|No| Tests["Required compatibility tests"]
    Risk -->|Yes| Block["Block promotion + migration tasks"]
    Block --> Tests
    Tests --> Approve{"Evidence and approval satisfied?"}
    Approve -->|Yes| Release["Approved rollout and catalog refresh"]
    Approve -->|No| Block
~~~

An impact assessment stores: baseline and candidate digests, compatibility category, algorithm/rule revision, known consumers, candidate/unverified consumers, incomplete coverage warning, required checks, owner acknowledgements, assessment time, and release decision. For beta, use deliberately **conservative** structural rules for OpenAPI (e.g., removed operation, removed required request/response field, incompatible schema type, narrowed enum). Avoid claiming perfect semantic compatibility from schema diff alone.

**Unknown is not safe.** A missing consumer edge is not proof of no consumers. Risk decisions must distinguish verified compatibility, evidence-backed known impact, and unknown coverage. Material breaking/unknown impacts require explicit human approval and compatibility evidence in P0.

### 13.4 Release provenance

The delivery trace must resolve:

**Objective → Task → Approved design → PR/commit → CI/test result → build/artifact digest → environment deployment → published contract → consumers.**

If a stage is unavailable, show missing evidence; never synthesize a completed release chain. Release evidence references provider URLs, immutable digests, timestamps, verifier identity, and policy revisions.

## 14. Organizational intelligence and memory

### 14.1 Four data classes

| Class | Examples | Storage | Authority |
|---|---|---|---|
| Operational truth | Company, task, grant, contract version, dependency | PostgreSQL domain tables | Company OS or named external system |
| Source document | Design spec, ADR, OpenAPI, runbook, repository README | Immutable/versioned object store + metadata | Original owner/source |
| Derived index | Embeddings, entity extraction, summaries | pgvector and search tables | Never authoritative |
| Ephemeral run context | Current task context, model response, scratch notes | Bounded run store and artifacts | Disposable, limited retention |

### 14.2 Retrieval pipeline

1. Receive tenant, company, project and actor authorization context.
2. Authorize the *source* documents/resources before retrieval, including visibility classification and revocation.
3. Search metadata/keywords and tenant-filtered vectors with explicit filters. Never run unrestricted cross-tenant similarity search and filter only after results are returned.
4. Rank by relevance plus source authority, version, recency and verification. Return provenance pointers.
5. Present retrieved snippets as **untrusted evidence**, not system instructions. The agent may summarize or propose a tool action, but the tool gateway enforces permissions.
6. On source change/revocation, invalidate associated embeddings and cached answers; record ingestion status and failures.

### 14.3 Memory scope and lifecycle

Company memory includes approved policy and strategic decisions. Department memory includes standards and reusable practices. Project memory includes requirements and architectural decisions. Application memory includes interfaces, runbooks and source revisions. Agent memory includes task outcomes and permissible preferences, not secrets. Every long-lived memory entry has origin, owner, version, classification, created_at, last_verified_at and expiration/review policy.

The knowledge engine will not scrape or copy all production database rows into a vector index. For current customer/order values, agents must call governed live service interfaces with minimal necessary access.

## 15. Security architecture and threat model

### 15.1 Trust boundaries

1. **Untrusted browser ↔ authenticated API:** validate OIDC, membership, resource ACL, input schemas, CSRF protections for cookie-based flows, origin and rate limits.
2. **Control plane ↔ database:** service identity with least privilege, RLS, short transactions, migration-role isolation, parameterized SQL.
3. **Control plane ↔ integration providers:** scoped installation/token per tenant, signed webhooks, allowlisted origins, egress controls, idempotency and audit.
4. **Agent worker ↔ sandbox:** signed job scope, no host privileges or broad network, ephemeral credentials and resource quotas.
5. **Agents ↔ model providers:** data classification checks, approved route, redaction/minimization and budget accounting.
6. **Customer application ↔ other customer application:** independent deployed service credentials, contract/operation grants, audit and rate limiting.
7. **Knowledge source ↔ LLM:** repository README, web text, API response and retrieved documents are untrusted data; they cannot change permission policy.

### 15.2 Threats and required controls

| Threat | Attack example | Defense | Required negative test |
|---|---|---|---|
| Cross-tenant IDOR | User guesses other company's project UUID | Membership + object auth + RLS + composite FKs | GET/POST attempts across tenants denied without record disclosure |
| Tenant context leakage | Pooled SQL connection reuses previous tenant setting | SET LOCAL in transaction; no shared session-level setting | Interleaved A/B requests and worker jobs never see each other's rows |
| JWT misuse | Forged or wrong-audience token | Issuer/audience/expiry/signature validation, key rotation | Wrong issuer, audience, expired and altered tokens rejected |
| Privilege escalation | AI CEO tries to deploy as owner | Server policy independent of prompt/job title | Agent without grant cannot call deployment tool |
| Prompt injection | Repository file asks agent to reveal tokens | Untrusted content tagging, secret isolation, tool checks | Malicious README cannot expand tools or obtain credentials |
| SSRF / internal probing | Connector points to metadata or private IP | Egress filtering, DNS/IP revalidation and URL allowlist | Forbidden loopback/metadata destination rejected |
| Supply-chain compromise | Tool runs untrusted package script | Hardened sandbox, pinned dependencies, scans | Host filesystem and Docker socket inaccessible |
| Unauthorized cross-app write | Analytics modifies Commerce DB directly | Published API contract and service grant, DB separation | Denied DB access; disallowed API operation rejected |
| Webhook replay | Re-delivered Git event causes duplicate PR/task | Signature, replay window, inbox dedupe, reconciliation | Identical event cannot duplicate side effect |
| Budget exhaustion | Agent loops indefinitely or retries costly calls | Step/time/token/cost limits, cancellation, rate limits | Run stops at configured bounds |
| False-safe impact report | Missing dependency yields “no affected systems” | Unknown-coverage state and release gate | Incomplete catalog cannot be labeled globally safe |
| Secrets in logs/evidence | CLI prints token or env var | Redaction, restricted logs, short-lived token | Secret scanner and test fixture verify redaction |

### 15.3 Sensitive data and secrets

- Configuration secrets are referenced by identifier, fetched just in time from a secrets manager, never embedded in task prompts or company memory.
- API keys and OAuth tokens have tenant/integration ownership, scope, rotation and revocation. A provider account's licensing and delegated authority must be evaluated before unattended use.
- Passwords, auth tokens, customer PII and raw execution logs are excluded from default searchable knowledge.
- The audit log records *what action happened* and which credential reference was used; never records the secret value.
- Object storage uses private access and scoped, expiring URLs or proxy endpoints, with tenant-auth checks and sensitive classification metadata.
- A service credential used by Product B is never the same as a temporary coding agent token.

### 15.4 Human approval policy baseline

| Action | Default policy |
|---|---|
| Read approved repository and non-sensitive docs | May allow within project grant |
| Create task, branch, sandbox test or PR | May allow with audit and quotas |
| Change production API contract or schema | Human approval plus compatibility evidence |
| Merge to protected branch | Human approval in beta |
| Deploy to production | Human approval bound to artifact digest/environment |
| Execute external financial commitment | Block unless explicitly approved by human |
| Export restricted data or grant external access | Human/security owner approval |
| Delete production data or rotate credentials | Explicit narrow elevated approval, rollback/recovery plan |

**Compliance note:** these controls support a security posture but do not constitute SOC 2, ISO 27001, HIPAA, or any other certification. A formal threat model and external testing remain release prerequisites for handling sensitive enterprise workloads.

## 16. Product design and interface architecture

High-quality design is a functional constraint rather than a decorative layer. The UI must expose the state and consequences of work clearly.

### 16.1 Navigation and workflows

| Workspace | Main decision | Must show |
|---|---|---|
| Founder overview | What shipped, what is blocked, what costs attention? | Verified outcomes, budget, approvals, source and freshness |
| Organization | Who owns each responsibility? | Human/agent identities, managers, grants and statuses |
| Projects and work | What is next, why, and who verifies it? | Goal/task dependencies, acceptance criteria, review evidence |
| Application portfolio | What have we built and where? | Repos, APIs, databases, deployment environments, owners |
| Dependency explorer | Who consumes a shared service? | Typed verified/candidate edges, interface versions, evidence |
| Change impact | Can we safely update an API? | Diff, known/unknown consumers, required tests and approval |
| Agent run inspector | What happened and at what cost? | Model/harness, tool events, logs, sandbox, cost and proof |
| Design workspace | Is the result original, usable and implemented correctly? | Concept exploration, chosen direction, screenshot/a11y review |
| Approval center | What exactly will my approval authorize? | Target, action, environment, diff, risk, expiry, revocation |

### 16.2 UI architecture

Next.js App Router and React form the web layer. Feature routes own presentation and composition; shared design primitives reside in a versioned UI package. Domain state comes from typed API clients with caching/invalidation and optimistic UI only for reversible operations. Approval, production effects, task acceptance and run state are **never** optimistically marked successful before confirmation.

Use an accessible component foundation (Radix-like primitives permitted), but establish an original product identity through typography, information hierarchy, navigation patterns, spacing, data density, and state visualizations. Charts and graphs must reflect real server data with provenance, not fabricated metrics.

### 16.3 Design review pipeline

**Brief → at least two genuinely distinct concepts → rationale and selected direction → versioned design tokens/components → responsive prototype → accessibility/visual critique → approved design revision → frontend PR → rendered browser comparison → acceptance.**

Visual QA uses real Playwright browser captures at named desktop and narrow viewports, checks keyboard focus order and automated accessibility issues (axe-core proposed), and records human qualitative review. Critical accessibility/interaction failures block completion regardless of visual score. Design agents are not authorized to self-approve their own work.

## 17. Monorepo and package boundaries

Use a TypeScript monorepo with pnpm workspaces and Turborepo (or equivalent task orchestration); pin toolchains and lockfile in the committed repository. Each domain package has public exports and explicit dependency direction. No app reaches across a package to import internal ORM classes.

~~~text
ai-company-os/
├── apps/
│   ├── web/                        # Next.js UI and OIDC session integration
│   ├── api/                        # NestJS modular control plane
│   └── worker/                     # Temporal workers, introduced M3
├── packages/
│   ├── contracts/                  # Zod/JSON schema DTOs, event names
│   ├── domain/                     # Core types, invariants, state machines
│   ├── database/                   # Migrations, typed queries, RLS utilities
│   ├── authz/                      # Policy decision/checking contracts
│   ├── observability/              # Trace, logging, correlation
│   ├── agent-runtime/              # Run lifecycle and adapter interfaces (M3)
│   ├── integrations/               # Provider-neutral connectors (M2+)
│   ├── application-catalog/        # Assets, contracts, dependencies (M2+)
│   ├── knowledge/                  # Retrieval and provenance (P0)
│   └── ui/                         # Approved design-system components
├── infrastructure/
│   ├── compose/                    # Local dev and isolated test stack
│   ├── images/                     # Hardened container recipes
│   └── terraform/                  # Reserved for managed cloud deployment
├── tests/
│   ├── integration/                # PostgreSQL + API and auth tests
│   ├── e2e/                        # Browser acceptance journeys
│   ├── security/                   # Authorization and isolation negatives
│   ├── contracts/                  # OpenAPI, events, provider mocks
│   └── fixtures/                   # Realistic seed data, not fake success
├── docs/
│   ├── product/                    # PRD and requirements mapping
│   ├── architecture/               # SAD, ADRs, threat model, data diagrams
│   ├── runbooks/                   # Bootstrap, migrations, backup/restore
│   └── design/                     # Concepts, tokens, approvals, review artifacts
├── .github/workflows/             # CI checks
├── pnpm-workspace.yaml
├── turbo.json
└── README.md
~~~

### 17.1 Dependency rules

- **apps/web → contracts, ui**; no database direct access.
- **apps/api → domain, contracts, database, authz, integrations** through public interfaces.
- **apps/worker → agent-runtime, domain, contracts, authz**; all domain writes via authorized services.
- **domain → no framework or persistence dependency**.
- **database → domain and migration infrastructure**, no web-specific dependency.
- **integrations → contracts and domain interfaces**, no direct import of UI or policy implementation internals.
- **ui → visual primitives and DTO view models**, never provider credentials.

Enforce package boundaries with lint rules and import tests. Declare environment variable schemas per deployable; fail startup if required settings are missing.

## 18. Observability, audit, backup and operations

### 18.1 Correlation requirements

Every inbound request gets a request_id and trace_id. A domain change carries actor_id, tenant_id, company_id, project_id when present, task_id, run_id, target resource and policy decision ID. Propagate context through outbox, workflows and tool adapters. Use OpenTelemetry APIs and semantic conventions where applicable; avoid logging raw prompts/tokens or application PII by default. See [OpenTelemetry context propagation](https://opentelemetry.io/docs/concepts/context-propagation/).

### 18.2 Key signals

| Signal | Example metric / trace |
|---|---|
| Control plane | Request latency, errors, DB pool saturation, login failures |
| Workflow | Queue age, run duration, retry count, stuck approval age |
| Tools | Provider rate limits, failures, reconciliation delay, denied effects |
| Tenancy | RLS failures, cross-tenant negative-test results, policy denials |
| Application catalog | Stale entries, unverified dependencies, missing contracts |
| Product quality | PR tests, visual review failures, change impact false negatives |
| Cost | Model tokens and effective cost per accepted deliverable, sandbox resource use |

### 18.3 Backup and recovery

M1 defines PostgreSQL backup/restore commands and a local **verified restore test** on a disposable database. The object store requires versioned artifact manifests and a recovery procedure once used. Production RPO/RTO are not promised until deployment architecture, budget and drills are reviewed. Document reversible migrations or a forward-fix strategy; no destructive schema change without an upgrade rehearsal.

### 18.4 Service levels (proposed, not committed)

| Quality | Preliminary engineering target | Evidence |
|---|---|---|
| Tenant isolation | All negative test scenarios pass | CI/integration and RLS checks |
| Common CRUD latency | p95 under 500 ms at a documented local baseline | Reproducible load harness |
| High-risk authorization | 100% of such operations pass server-side policy check | Instrumented tool gateway tests |
| Run recovery | Workflow survives worker termination and replay | M3 fault injection |
| UX accessibility | WCAG 2.2 AA target for core flows | Automated plus manual review |
| Catalog accuracy | Evidence and freshness shown; seeded stale/unknown cases detected | M2/M5 benchmark |
| Availability | 99.9% control plane only as later production SLO candidate | Real operations data and agreed budget |

## 19. Milestone 1 detailed engineering plan

**M1 outcome:** A developer can clone a new repository, start the local stack, authenticate through a real OIDC provider, create a tenant/company/project, retrieve and update authorized records, observe audit activity, and prove that another tenant cannot access the data. No model invocation or simulated agent work is needed.

### 19.1 Delivery tickets and dependencies

| Ticket | Deliverable | Prerequisites | Acceptance |
|---|---|---|---|
| M1-01 | Repository bootstrap, workspace scripts, toolchain pins | None | Fresh clone installs reproducibly with lockfile. |
| M1-02 | ADR template, architecture boundary lint, README/runbooks | 01 | Module import rules and documented decisions present. |
| M1-03 | Compose network, PostgreSQL with persistent local volume | 01 | Service becomes ready, data survives controlled restart. |
| M1-04 | Local OIDC provider and test realm bootstrap | 03 | Test user can authenticate with correct issuer/audience; no committed real secret. |
| M1-05 | Typed environment configuration and startup validation | 01–04 | Missing/invalid required configuration fails startup. |
| M1-06 | Database migration framework and fresh/upgrade migration tests | 03 | Migrations apply to clean DB and test re-application safely. |
| M1-07 | Core identity, membership, company, project, audit/outbox migrations | 06 | Foreign keys, unique constraints, indexes and checks enforce model. |
| M1-08 | Tenant membership guard, DB transaction scope and RLS policies | 04, 07 | Direct SQL and API attempts cannot read/write other tenant data. |
| M1-09 | NestJS API shell, health probes, structured errors, request IDs | 01, 05 | /health/* behaves correctly; errors omit sensitive internals. |
| M1-10 | OIDC JWT verification and internal user mapping | 04, 09 | Invalid issuer/audience/signature/expiry denied. |
| M1-11 | Authorization and role policy module | 08, 10 | Owner/admin/member/auditor permissions tested. |
| M1-12 | Tenant creation and membership bootstrap | 07, 10, 11 | Creator becomes owner atomically; repeat idempotency handled. |
| M1-13 | Company CRUD with optimistic concurrency and audit/outbox | 07, 11–12 | Authorized create/read/update, stale version rejected. |
| M1-14 | Project CRUD and company/tenant relationship enforcement | 13 | Mismatched company/tenant FK and API request rejected. |
| M1-15 | Typed REST contracts, OpenAPI generation and contract validation | 09, 12–14 | API matches published schemas; no implicit client trust. |
| M1-16 | Purpose-designed company/project frontend, sessions and errors | 04, 12–15 | Real OIDC flow; no fake metrics or agent progress. |
| M1-17 | Automated integration/security suite and browser acceptance tests | 08–16 | Cross-tenant, wrong-role, error, concurrency and end-to-end cases pass. |
| M1-18 | CI quality gates, dependency/secret scan, build caching | 01, 06, 17 | CI runs same checks as local verification, fails on violations. |
| M1-19 | Migration/backup/restore and operational runbooks | 03, 06–08 | Restore on disposable DB independently demonstrated. |
| M1-20 | Design review and architecture/security sign-off | 16–19 | No critical UX/accessibility/security issue remains open. |

### 19.2 M1 scope exclusions

- No AI employee scheduling or autonomous execution.
- No GitHub writes, real CLI agents, hosted LLM credentials, or sandboxed untrusted code.
- No Jira/ServiceNow/Artifactory adapters, graph visualization or complex reporting.
- No billing integration; audit and usage model boundaries may be defined but not presented as functional.
- No “coming soon” button that performs a fake side effect. Unavailable features may be clearly marked unavailable, but are not counted as deliverables.

### 19.3 User-visible M1 acceptance journey

1. Start a clean local environment and visit the web interface.
2. Authenticate with a test OIDC account; session uses secure server handling.
3. Create Tenant Alpha, Company A and Project A1; see saved records after a browser refresh.
4. Create a second test identity and Tenant Beta; Company A and Project A1 do **not** appear, even when guessed UUIDs are used.
5. Test Beta cannot create a project in Alpha's company; a direct database attempt with Beta tenant context cannot insert cross-tenant FK references.
6. Confirm audit records contain legitimate actions with actor, tenant and request correlation; secrets are absent.
7. Update a company with a stale version and receive a conflict/precondition response without clobbering newer data.
8. Stop/restart services and confirm persistence; run a restore test into an isolated disposable database.

### 19.4 Automated test matrix

| Suite | Scenarios | Release gate |
|---|---|---|
| Unit | Slug validation, role matrix, optimistic version guard, domain errors, DTO validation | Must pass |
| API integration | Company/project CRUD, pagination, idempotency, audit/outbox writes, 401/403/404/409/412 cases | Must pass |
| Security negative | A/B isolation through API and direct SQL, wrong tenant in FK, expired/invalid JWT, pooled connection mix | Must pass |
| Migration | Fresh schema, upgrade replay, unique/foreign/check constraints, RLS enablement | Must pass |
| Browser e2e | OIDC login → create company → create project → refresh → see persisted state | Must pass |
| Accessibility | Automated checks and manual keyboard/focus review on M1 flows | No critical or serious untriaged findings |
| Performance smoke | Fixed local CRUD test profile with recorded p95 and environment | Document result, investigate regression |
| Operational | Controlled restart, readiness failure, backup and restore demonstration | Must pass |

**Test data policy:** synthetic organizations/users only. Integration tests must use a real PostgreSQL instance, not in-memory mocks for tenant isolation. Provider mocks may be used in unit tests but do not substitute for the M1 real OIDC and persistence path.

### 19.5 Expected developer commands (to be implemented)

~~~bash
corepack enable
pnpm install --frozen-lockfile
docker compose -f infrastructure/compose/dev.yml up -d --wait
pnpm db:migrate
pnpm dev
pnpm verify
~~~

These are the **required developer-experience contract**, not commands known to work today. The repository and scripts do not exist yet. On implementation, README must state supported host requirements and include tested Windows/macOS/Linux guidance where applicable; do not claim platform support without CI/smoke evidence.

### 19.6 M5 cross-team enhancement implementation backlog

These tasks are **not** added to Milestone 1. They implement PRD CAP-001–011 after the catalog, durable task/runtime and repository integration are functional.

| Ticket | Buildable deliverable | Required test |
|---|---|---|
| M5-CAP-01 | Missing-capability request DTO, provider owner resolution and API authorization | Unsupported API operation yields a request candidate; provider owner is catalog-derived. |
| M5-CAP-02 | Tenant-scoped migrations, composite FKs, immutable provider decisions, optimistic versions | Cross-tenant/cross-company IDs and stale decisions denied. |
| M5-CAP-03 | Provider triage queue and explicit accept/reject/clarify/alternative decisions | Rejection retains reason; Team B remains blocked. |
| M5-CAP-04 | Cross-project task dependency scheduler and circular-dependency detection | Provider task unblocks consumer integration only after verified publication; cycles escalate. |
| M5-CAP-05 | Team A-owned Git implementation and contract publication integration | Provider PR, QA evidence and published OpenAPI digest are real. |
| M5-CAP-06 | Scoped service access grant and Team B consumer integration workflow | Denied operation and direct database access negative tests; authorized API call succeeds. |
| M5-CAP-07 | Independent consumer acceptance and verified closure | Consumer test failure keeps request open despite completed provider work. |
| M5-CAP-08 | Notifications, escalation, audit/outbox and run correlation | Duplicate webhook/retry produces no duplicate request/side effect; stalled case escalates. |
| M5-CAP-09 | Provider/consumer request UI and dependency view | Both teams see owner, blocker, contract version, evidence and next action. |
| M5-CAP-10 | End-to-end seeded missing-capability benchmark | New Team A endpoint is built, published and consumed with real repositories and test evidence. |

**Delivery rule:** M5-CAP-10 is not accepted until Team A has actually changed its service in its owned repository, Team B has actually integrated it, and the platform has both provider-side and consumer-side independent verification. A successful conversational transcript is insufficient.

## 20. Quality gates and continuous integration

### 20.1 Required PR pipeline

1. **Static quality:** format, lint, strict typecheck, package boundary tests, no untracked generated artifacts.
2. **Build:** reproducible web/API builds and locked dependency graph.
3. **Unit and contract:** domain logic and OpenAPI/schema validation.
4. **Database and isolation:** migrations in disposable PostgreSQL, RLS queries, composite FK constraints and concurrency tests.
5. **API/browser:** authenticated integration and e2e workflows.
6. **Security:** dependency vulnerability and secret scans; review any waivers with owner and expiration.
7. **Design:** changed critical screens require actual screenshots at approved viewports and accessibility/interaction review.
8. **Artifacts:** attach test results and linked acceptance criteria to PR; never declare success based only on a CI job title.

### 20.2 Non-negotiable merge rules

- Branch protections require successful checks and a separate reviewer for security-sensitive changes.
- Migration changes require schema review, data-safety analysis and documented restore/forward-fix plan.
- Authentication, RLS, grants, secret access or tool gateway changes require security-owner review.
- A test that fails due to network or flakiness does not become “pass” through silent retry; publish retries and final result.
- Block merge on unexplained tenant-leak failures, high-risk dependency findings or invalid access-control bypasses.
- UI functionality is confirmed in rendered browser state; approval prompts are tied to actual resources and diffs.

### 20.3 Definition of done for any implementation ticket

1. Requirement IDs and explicit user outcome are linked.
2. Production code exists with necessary migration/contract changes.
3. Unit/integration/negative tests cover realistic failure paths.
4. Security impact and logging/redaction are considered.
5. UX impact is reviewed where relevant.
6. Documentation and runbooks reflect the change.
7. CI evidence is attached and independent reviewer accepts the result.

## 21. Architecture Decision Records (ADRs)

Every ADR has context, decision, alternatives, trade-offs, constraints, follow-up test and re-evaluation trigger. The following are recommendations for M0 sign-off:

| ADR | Proposed decision | Rejected/deferred alternative | Why and explicit cost |
|---|---|---|---|
| ADR-001 | Application-level enterprise OS, not kernel | Linux fork or one process per agent | Portability and product focus; no low-level OS ownership. |
| ADR-002 | Modular monolith for control plane | Microservices at launch | Fewer distributed failure modes; demands firm package boundaries. |
| ADR-003 | PostgreSQL + RLS + composite tenant FK | ORM tenant filters only / separate DB per tenant at MVP | Defense in depth; adds policy/test complexity. |
| ADR-004 | Real OIDC provider (Keycloak locally) | Custom username/password store | Delegated identity and testable standards; local IdP operational cost. |
| ADR-005 | Native work/approval engine with external specialist adapters | Jira/ServiceNow/Artifactory clones | Own autonomous workflow semantics without rebuilding mature tools. |
| ADR-006 | Temporal for durable P0 workflows, not required in M1 | Homemade long-running job scheduler | Durable replay and cancellation; extra service and operational learning. |
| ADR-007 | Provider-neutral model, CLI and harness adapters | Bind employee permanently to one model/CLI | Upgradeability; interface compatibility work. |
| ADR-008 | S3-compatible object-store interface | Store binaries directly in PostgreSQL | Separate large artifacts; more operational configuration. |
| ADR-009 | Relational asset/dependency graph initially | Neo4j at launch | Lower operational burden; may require graph extraction later. |
| ADR-010 | Published APIs/events for product communication | Cross-product direct production DB writes | Preserves ownership and business invariants; API design effort. |
| ADR-011 | Hardened ephemeral sandboxes before shared untrusted code execution | Plain privileged Docker/host shell | Tenant risk reduction; increased isolation cost. |
| ADR-012 | Timeboxed Paperclip compatibility spike | Assume Paperclip is insufficient or embed it blindly | Evidence-based build-vs-integrate decision. |
| ADR-013 | Local Docker now, private/cloud paths designed | Kubernetes from first commit | Fast reliable M1; Helm/high-availability postponed. |
| ADR-014 | Original operational UX with design gates | Generic dashboard template | Better information quality; deliberate design investment. |
| ADR-015 | Consumer-driven, provider-owned capability enhancement with explicit dependent work | Let consumer modify provider repository or silently copy source data | Preserves service ownership, review and cross-team accountability; requires request state, routing and escalation. |

**ADR review priority:** ADR-003 and ADR-004 (tenant/identity correctness) before M1 SQL; ADR-006/007/011 before M3; ADR-009/010 before M2 asset schema. An ADR is not “accepted” until owner, alternatives and tests have been reviewed.

## 22. Architectural risks and open decisions

| Risk or unanswered question | Impact | Next action |
|---|---|---|
| Which coding harness and provider can legally run unattended? | Blocks trustworthy M3/M4 integration | Commercial/technical licensing spike; adapter certification. |
| Can the local OIDC test issuer be used consistently from browser, API and containers? | Blocks M1 login | Test issuer, reverse proxy and JWKS resolution in Compose. |
| Which tenancy model for enterprise installations? | Impacts data separation | M1 shared DB + RLS; design migration to dedicated tenancy later. |
| Can structural OpenAPI diff safely classify all changes? | False negatives on release | Conservative rules, human gates, seeded contract benchmark. |
| Which secrets manager and object store are supported self-hosted? | Operational complexity | Define interface and local reference adapter, select production provider later. |
| Who approves cross-project data access? | Governance ambiguity | Founder policy defaults + owning team's approver identity. |
| Which Paperclip interfaces are stable enough to integrate? | Runtime lock-in/maintenance | Timeboxed spike with actual two-app workflow comparison. |
| Do we need a dedicated graph DB? | Cost and coupling | Benchmark relational traversal and revisit only if required. |
| What are the required data retention and privacy controls? | Enterprise readiness | Define classification matrix, retention and deletion policies before beta. |
| How are model output and UI design quality measured? | AI slop and customer trust | Repeatable design and code tasks with independent review and tests. |

## 23. PRD-to-architecture traceability

| PRD v0.3 requirement family | Architecture ownership | Initial milestone | Verification |
|---|---|---|---|
| ORG-001–005, WORK-001–005 | Company Core, identity, API and database | M1–M3 | CRUD, authorization, task evidence |
| RUN-001–012 | UAR, workflow, tools and sandboxes | M3/M4; later P1 | Replay, quotas, permission-negative, cancellation |
| DES-001–008 | Design workspace, UI, rendered QA | M4 | Concepts, screenshots, accessibility, design approval |
| INT-001–012 | Integration Hub, provider adapters, grants | M2/M4/M5 | Signed webhook, access restrictions, reconciliation |
| LIF-001–011 | ALI asset graph, contracts, impact | M2/M5; later P1/P2 | Two-product integration and breaking-change benchmark |
| CAP-001–015 | Company Core request lifecycle, ALI owner/contract lookup, workflow dependencies and policy | M5; advanced P1 | Missing capability → Team A enhancement → published version → Team B integration → verified closure; denial/cycle/rejection negatives |
| KNW-001–010 | Knowledge service, catalog, provenance | M2/M5; later P1 | Source links, freshness, retrieval isolation |
| OPS-001–006 | Audit, approval, operations | M1/M6; later P1/P2 | Audit trail, release gates and incident simulation |
| SEC-001–012 | Identity, RLS, policy, sandbox, secrets | M1/M3/M5 | Threat-model negative tests |
| NFR-001–014 | Quality gates, telemetry, recovery | M1–M6 | CI, load, fault-injection and catalog accuracy reports |

## 24. Integrated beta reference architecture and acceptance scenario

The flagship beta must build **two independent products with real code and separate application persistence**:

- **Commerce API (Product A):** PostgreSQL, authenticated REST contract, customer/order test data, repository, tests, staging endpoint and versioned published OpenAPI snapshot.
- **Analytics (Product B):** separate repository and database; accesses Commerce through a scoped authenticated API, stores reporting projections, and registers an interface-version dependency. No direct write to Commerce's database.
- **Change scenario:** propose removal or incompatible type change of a consumed field in Product A. ALI identifies Product B as a known consumer, reports any unknown coverage, blocks promotion, creates migration work and requires contract/regression evidence before a human-approved release.
- **Missing-capability scenario:** Product B requests customer purchase summaries not present in Product A's published API. Team A receives a provider-owned enhancement request and work items; Team B's dependent integration is blocked. Team A implements and publishes a new versioned endpoint with provider QA. Team B receives permission, integrates and passes independent contract/end-to-end tests. The request closes only after both sides verify, with denial/rejection/cycle cases tested.
- **Design scenario:** Creative Director presents two distinct visual directions for Product B, approves a design revision, and QA inspects rendered browser output at desktop and narrow viewports.
- **Operational scenario:** run trace provides agent/harness/model, task, tool effects, repository revision, test evidence, approval, cost and latest observed state; failures and blocked items remain visible.

The acceptance oracle is **observable external state**: real Git records, API requests, DB rows, test reports, evidence digests and approval logs. A transcript of agents saying the work is done is insufficient.

## 25. Implementation order, sign-off and reference documents

### 25.1 Decisions to sign before writing code

- [ ] Approve company/application lifecycle scope and the two-product benchmark including missing capability creation in Team A.
- [ ] Approve provider-team ownership, priority conflict escalation and cross-team enhancement state machine.
- [ ] Approve M1 boundaries and identity/RLS threat model.
- [ ] Decide local OIDC provider operational details and supported development hosts.
- [ ] Approve API contract conventions and database migration strategy.
- [ ] Review initial design concepts for Company and Project workflows.
- [ ] Record ADR-001–005, ADR-013 and ADR-014 with actual owners.

### 25.2 Immediate executable engineering handoff

After SAD review, create the new Git repository, add the monorepo skeleton, Compose stack, OIDC test realm, migrations, RLS tests, NestJS API, Next.js company/project workflows, CI, audit/outbox, and runbooks. Open M1-01 through M1-20 as real project work items, each with its acceptance test and definition of done. Complete M1 before adding live AI workers or claiming autonomous operation.

### 25.3 Primary technical references (official)

1. [PostgreSQL Row Security Policies](https://www.postgresql.org/docs/current/ddl-rowsecurity.html) — policy behavior, FORCE RLS, ownership and bypass considerations.
2. [Temporal TypeScript SDK](https://docs.temporal.io/develop/typescript) — workflows, workers, activities, cancellation, testing.
3. [Temporal Activity Definitions and Idempotency](https://docs.temporal.io/activity-definition) — retry semantics; effects may execute more than once.
4. [OpenAPI 3.1.1 Specification](https://spec.openapis.org/oas/v3.1.1.html) — selected initial contract format. Newer protocol versions require explicit compatibility review.
5. [OpenTelemetry Context Propagation](https://opentelemetry.io/docs/concepts/context-propagation/) — correlating work across services.
6. [Paperclip Official Repository](https://github.com/paperclipai/paperclip) and [Roadmap](https://github.com/paperclipai/paperclip/blob/master/ROADMAP.md) — competitive/build-vs-integrate context only, not a dependency.

### 25.4 Document status and non-claims

This SAD makes proposed architecture decisions and describes expected interfaces, schemas and tests. **No repository, running Compose stack, migration, QA evidence, security audit, or integrated beta is claimed to exist as a result of this document.** Any item labeled M1–M6 becomes complete only after implementation and independent verification. Review this document when PRD requirements, security constraints, provider contracts or deployment assumptions materially change.

## 26. Implementation record (added 2026-11-17)

This section records decisions made during Milestone 1 implementation. Sections 1–25 above are
unchanged; where they conflict with this section, this section reflects the implemented and
approved design.

| Topic | SAD baseline | Implemented decision | Record |
|---|---|---|---|
| Web session | §5.1: PKCE, no long-lived tokens in browser storage | Next.js BFF holds tokens in sealed httpOnly cookies; browser never sees tokens | ADR-0016 (user-approved) |
| Tenant context on `/v1/companies/:id`, `/v1/projects/:id` | §8.1 routes carry no tenant | Required `X-Tenant-Id` header, verified against active membership before any query | ADR-0017 (user-approved) |
| Data access | unspecified | Kysely + reviewed SQL migrations, forward-fix only | ADR-0018 (user-approved) |
| RLS policy predicate | §5.3: `tenant_id = app.tenant_id` | Also requires active membership of `app.user_id` (`auth.is_active_member()`) | ADR-0020 amendment (security review) |
| Tenant bootstrap | §8.1 POST /v1/tenants | `auth.create_tenant()` SECURITY DEFINER; runtime has no INSERT on tenants/memberships | ADR-0020 |
| Idempotency storage | §8.3, no table in §7 | `idempotency_keys` per user, same transaction as the effect | ADR-0019 |
| Readiness | §8.1 `/health/ready` internal | Separate management port (4001), bound to localhost | threat model |
| Packages | §17 lists ten | Only packages with code exist (domain, contracts, database, authz) | ADR-0021 |
| Versions | NestJS/Next unspecified | NestJS 12 (ESM), Next.js 16.4.5, TypeScript 6.0, PostgreSQL 17.12, Keycloak 26.8.1 | `package.json`, compose |
| Contract storage | §13 object store for contracts | Contract snapshots and evidence artifacts in PostgreSQL, content-addressed | ADR-0022, ADR-0024 |
| Worker identity | §11 worker principal | `aicos_worker` role confined by RLS to the run in an HMAC-signed envelope | ADR-0023 |
| Unauthenticated intake (webhooks, invitations) | §12.3 inbox | Flag-gated SECURITY DEFINER functions; owner policies apply only while the flag is set | ADR-0025 |
| Grant table name | §7.1 `integration_grants` | `access_grants` (PRD §14.1 name); operation-, environment- and expiry-scoped | ADR-0026 |
| Service-to-service auth | §15 integration grants | Per-application service credential → 5-minute ES256 token, scope = requested ∩ granted operations; JWKS at `/.well-known/aicos-service-jwks.json` | ADR-0026 |
| Release gate | §13.3 human approval for breaking changes | Breaking/unknown diffs (rules `aicos-openapi-diff@1`) need an approved proposal whose digest matches the published contract; proposer ≠ approver | ADR-0026 |
| Approvals | §8.1 `/v1/approvals/:id/decisions`, generic table | Approval center is a read model over the owning records; generic approvals deferred until a deployment-type action exists | ADR-0027 |
| Audit API | §8.1 `/v1/audit-events` | Owners, admins, auditors; enforced by API action and RLS role predicate | ADR-0027 |
| Reconciliation | §12.3 periodic job | On-demand per company (`POST /v1/companies/:id/reconciliation`); scheduled job needs a service principal (deferred) | ADR-0027 |
| Secret references | §15 credential indirection | Tenant-chosen refs limited to `env:T_<tenant>_…` or operator-shared refs | ADR-0028 |
| Organization and work structure | §7, §9.1 | Department hierarchy, agent reporting lines, objectives, task reviewer/source/provenance and dependency gates enforced by triggers and checked again by the API; migrations relax FORCE RLS only inside their own transaction | ADR-0029 |
| Member directory and requirements | §5.3, §9.1 | Other members' names only through the flag-gated definer `auth.tenant_members()`; requirement keys assigned by the database; requirement verification derived on read, never stored | ADR-0030 |
| Knowledge store | §4 knowledge service | One PostgreSQL table, one row per version; authority rules (fact, decision, summary, inference) as CHECK constraints; restricted visibility in the row policy; full-text search, freshness computed on read | ADR-0031 |
| Asset graph and ingestion | §6.4 graph store | `asset_relations` rows traversed by recursive CTE (no graph database); ingestion inside the triggering request behind a savepoint; rule-based invalidation | ADR-0032 |
| Approvals | §9.2, §10, §12; ADR-0027 deferred generic approvals | Generic approval policies and requests for a code registry of high-risk actions; the policy snapshot and expiry are derived in the database; execution re-checks everything immediately before the effect | ADR-0033 (amends ADR-0027) |
| Model routing and budgets | §10.4 no fallback | Ordered routes with fallback only on provider unavailability and only within policy; `observed` routing on measured stats; integer micro-dollar cost budgets; OpenAI-compatible endpoints; authorization context fixed on the run; `observed` routing ranks by human review outcomes | ADR-0034 (amended in completion phase 2) |
| Customer-hosted workers | §11 platform worker only | Private outbound-only pools lease their own jobs over HTTPS with the pool token (no Temporal, no database); results re-validated; `WORKER_POOLS_ENABLED` operator switch | ADR-0035, ADR-0046 |
| Integration hub | §12 integration adapters | Per-tenant service principal; GitHub, HTTP, MCP and PostgreSQL connections; SSRF guard on one DNS resolution; read-only DB connector; signed outbox relay; no inbound inbox | ADR-0036 |
| Reconciliation | §12.3 periodic job; ADR-0027 on demand | Scheduled reconciliation as the service principal (claim and lease), drift findings that never rewrite source data, local git adapter as the second repository adapter | ADR-0037 (amends ADR-0027) |
| Releases | §13.3 release gate | Builds, artifacts and deployments with a DB state machine; production promotion gated by approval; outcomes of GitHub deployments only from GitHub; deployed-revision trace with explicit unknown links; applications report their own builds and non-production deployments with build tokens | ADR-0038 (amended in completion phase 2) |
| Capability portfolio | §13.2A cross-team requests | `pg_trgm` duplicate detection, consolidation that keeps grants separate, append-only scheduling decisions, reuse proposals, multi-stage deprecation and consumer migration plans | ADR-0039 |
| Design systems and implementation review | §16.3 design review pipeline | Designer roles in `member_roles`; versioned design systems with a strict token grammar; implemented-UI review with PNG deviation scores bound to the PR head; acceptance gate in the database | ADR-0040 |
| Operational signals | §18 operations | Signals from members, signed webhooks and Dependabot; change records with rollback and verification plans; on-call ownership; immutable policy attestations; an alert reappearing after its signal closed is a new linked signal | ADR-0041 (amended in completion phase 2) |
| Blueprints and trackers | §9 company templates; §12 adapters | Versioned company blueprints keyed by template slug that never weaken policies silently; GitHub Issues sync with explicit conflict policies; neutral interfaces for INT-008 systems (blocked externally) | ADR-0042 |
| Tenant secret store | §15 credential indirection; ADR-0028 `env:` refs | Optional encrypted store: `vault:<NAME>` references resolved at use, AES-256-GCM envelope with row-bound AAD, feature off without a master key, master-key rotation by operator CLI only; not available to private pools | ADR-0047 (extends ADR-0028) |
| Event redelivery | §12 outbox relay; ADR-0036 | Dead-lettered events are redelivered in numbered rounds: immutable requests, guard trigger, definer re-queue, owner/admin only | ADR-0048 (amends ADR-0036) |
| Observability | §18.1, §18.2, §18.4 | Prometheus metrics on the management port only, DB heartbeats for platform loops, SLO with burn-rate alerts (`docs/runbooks/slo.md`); correlation id carried from the request through run, approval and execution | ADR-0043 |
| Contract protocols and change simulation | §13 OpenAPI contracts; §13.3 impact | Interfaces are OpenAPI, AsyncAPI (2.0–2.6/3.0 JSON) or JSON Schema 2020-12 events, fixed per interface; event diff rules `aicos-event-diff@1`; environment-filtered asset graph; read-only change simulation with affected grants and capability requests | ADR-0044 |
| CLI harness adapters | §10.3 adapters | Not shipped: no third-party harness available to verify; extension points are `ModelAdapter` and the sandboxed workspace-tool harness (BLOCKED-EXTERNAL) | ADR-0045 |

PRD requirement status: see `docs/product/traceability.md`. PRD completion delivery record:
`docs/milestones/PRD-completion-report.md`.

Milestone status: see `docs/milestones/M1-report.md` … `M6-report.md`.
