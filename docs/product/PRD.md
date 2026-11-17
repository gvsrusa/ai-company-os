# AI Company OS — Product Requirements Document

Enterprise AI Operating Platform | **Version 0.3 — Cross-team capability evolution** | 15 November 2026

**Status:** Draft for founder, product, security, design, and engineering review. This is a proposed product specification, not a statement that the features exist or that market assumptions are validated.

**Version note:** v0.3 extends v0.2 with an explicit **consumer-driven, provider-owned capability enhancement workflow**: when Team B needs functionality that Team A's service does not expose, Company OS requests, plans, delivers, verifies, and publishes a Team A-owned enhancement before Team B integrates. Earlier revisions remain in document history.

# Document control

| Field               | Value                                                                                   |
|---------------------|-----------------------------------------------------------------------------------------|
| Product             | AI Company OS / One-Person Enterprise OS                                                |
| Audience            | Founder, product, design, architecture, engineering, security, operations               |
| Initial deployment  | Local Docker development; cloud and self-hosted paths preserved                         |
| First market        | Solo founders and small software product teams                                          |
| System scope        | Company control plane + governed agent execution + enterprise integration and knowledge |
| Priority vocabulary | P0 = initial release; P1 = next release; P2 = future                                    |

## Revision history

| Version | Date | Summary |
|---|---|---|
| 0.1 | 2026-11-15 | Original one-person enterprise architecture and MVP concept. |
| **0.2** | **2026-11-15** | Added competitive positioning, explicit product boundaries, lifecycle intelligence requirements, cross-product demo, testable gates, and integration strategy. |
| **0.3** | **2026-11-15** | Added cross-team capability gap detection, enhancement requests, provider ownership, dependency-aware scheduling, contract publication, consumer verification, and engineering acceptance. |

# 1. Executive summary

AI Company OS enables one founder or a small human team to **build and operate a portfolio of real software products through governed AI teams**. Users define companies, departments, AI employees, objectives, projects, policies, and budgets. Employees execute bounded work through approved commercial or open-weight models, CLI coding agents, SDK harnesses, and specialist enterprise systems.

**Differentiating product promise:** a company not only delegates work—it knows which applications, repositories, APIs, databases, builds, deployments, and teams it owns; can discover and safely reuse existing capabilities; can trace changes across dependent products; and can maintain its portfolio after launch. Every important claim of completion is backed by verifiable evidence.

When an existing capability is **missing**, the consuming team can request an enhancement from the owning team. The owning team decides how to extend its service and publishes a verified contract; the consumer is unblocked only when its integration is independently verified. This cross-team service evolution is a core enterprise workflow, not an informal chat between agents.

This is an application-level enterprise operating platform, not a new OS kernel or replacement for Linux, Git, Jira, ServiceNow, or Artifactory. It provides a unified organizational and software-lifecycle control plane while specialist systems remain authoritative for their own records. The first customer segment is technical solo founders and small teams building and maintaining multiple applications; the long-term vision encompasses broader enterprise departments and business operations.

# 2. Problem, opportunity, and positioning

- Fragmented agent tools can generate artifacts but do not maintain coherent organizational ownership, memory, dependencies, governance, or long-term operations.

- A solo founder cannot easily coordinate product, design, engineering, QA, security, release, and operations across multiple products.

- Existing enterprise platforms manage work and assets but are not designed around bounded, auditable AI employees performing verified work.

- Positioning: enterprise operating capabilities with a small human team; not a promise of fully autonomous legal or financial responsibility.

- The agent-company market already contains capable orchestration products. Company creation, org charts, scheduling, budgets, approvals, multi-model compatibility, CLI adapters, skills, and tool integrations are **baseline requirements**, not a competitive moat.

## Competitive context: Paperclip and category boundaries

As of **15 November 2026**, Paperclip publicly documents AI employees, reporting hierarchies, goals and tasks, heartbeats/scheduling, budgets, approval and review gates, multiple model and harness integrations, connected apps, MCP tooling, workspace execution, skills, and artifacts. Its roadmap includes knowledge and memory. Therefore, AI Company OS **must not claim uniqueness** merely for having agents, company dashboards, skills, connectors, approvals, or sandboxed workers. Sources: [Paperclip website](https://paperclip.ing/), [official GitHub repository](https://github.com/paperclipai/paperclip), [roadmap](https://github.com/paperclipai/paperclip/blob/master/ROADMAP.md).

The product hypothesis is that an **application-lifecycle system of record and dependency-aware change engine** can be differentiated from agent workforce management. This is a proposed product focus, **not a verified claim that Paperclip cannot perform the workflows through plugins or custom agents**. Validate with a repeatable competitive benchmark before final positioning.

| Capability | Competitive treatment | AI Company OS commitment |
|---|---|---|
| AI org charts, multi-agent delegation, schedules, budgets | Category baseline | Implement or integrate; do not market as unique. |
| Commercial, open-weight, local models; CLI and SDK harnesses | Category baseline / parity | Provider-neutral compatibility and policy enforcement. |
| Application, repository, API, and data-asset inventory | Proposed product focus | Typed, versioned enterprise asset registry with authoritative source references. |
| Cross-project integration and reuse | Proposed product focus | Discover contracts, request permissions, use supported APIs/events, record ownership and consumption. |
| Dependency-aware software changes | Proposed product focus | Impact analysis, contract testing, coordinated migration tasks, and release gates. |
| End-to-end software lifecycle provenance | Proposed product focus | Trace objective → requirement → design → PR → build → deployment → service and its consumers. |
| Continuous operations across deployed products | Long-term strategic expansion | Incidents, maintenance, releases, vulnerabilities, change management, and observability. |

**Competitive validation gate:** prototype the same two-application dependency-and-migration scenario in Paperclip and AI Company OS, compare actual behavior and required customization, and record findings. Avoid an unsupported feature-gap claim if Paperclip can satisfy the scenario.

# 3. Goals, non-goals, and principles

| Type      | Statement                                                                                                               |
|-----------|-------------------------------------------------------------------------------------------------------------------------|
| Goal      | A founder can create an AI software company and produce verifiable code, design, tests, and deployment-ready artifacts. |
| Goal      | Agents can discover and safely reuse prior applications, APIs, data assets, and design systems.                         |
| Goal      | Provider-neutral model, harness, CLI, and enterprise-tool integration with auditable permissions.                       |
| Goal      | Support continuous maintenance, incidents, change coordination, and company-level visibility over time.                 |
| Goal      | Keep a trustworthy, versioned graph of applications, repos, data assets, contracts, deployments, and their dependencies. |
| Goal      | Detect known downstream impact before breaking changes and coordinate verified remediation.                            |
| Non-goal  | Build native Git hosting, full Jira/ServiceNow/Artifactory equivalents, or a Linux distribution in the MVP.             |
| Non-goal  | Allow unreviewed production deployments, unrestricted database writes, or unlimited autonomous spend.                   |
| Non-goal  | Claim generic agent coordination or multi-model integration is novel.                                                    |
| Non-goal  | Treat embeddings, conversational summaries, or AI conclusions as authoritative live application data.                   |
| Principle | Company OS owns work and governance; external tools remain authoritative for their specialized resources.               |
| Principle | Memory is derived knowledge with provenance; operational source systems remain authoritative.                           |
| Principle | An agent identity is persistent; an execution run is bounded and ephemeral.                                             |
| Principle | Reuse via published APIs/contracts by default; direct production database writes require exceptional approval.          |
| Principle | No fake progress, unverified deployment status, or guessed dependencies are shown as fact.                               |

**Product invariants (future-proofing):**

1. A canonical company resource ID must not depend on GitHub, Jira, one model, or one harness.
2. Every resource has an accountable owner, tenancy scope, external source reference, and recorded provenance.
3. The enterprise graph consists of typed, versioned relationships; inferred edges are marked unverified until checked.
4. Execution tool permission is the intersection of tenant, company, project, agent, connection, and environment policies.
5. Business-domain data remains in the owning application's system of record; the platform stores metadata and authorized derived knowledge.
6. Company workflows and agent runtime can deploy independently; organization state survives harness/provider changes.

# 4. Personas and jobs to be done

| Persona                     | Primary jobs                                                                             |
|-----------------------------|------------------------------------------------------------------------------------------|
| Solo founder / owner        | Create a company, set strategy, approve high-risk work, view outcomes and spend.         |
| Technical founder           | Connect repositories, configure execution, inspect code/tests, approve PRs and releases. |
| Human team lead             | Assign objectives, monitor agents, enforce policies, resolve blockers.                   |
| Security / IT administrator | Configure identity, secrets, integrations, audit, environments and access.               |
| Integration developer       | Publish adapters, service contracts, tools and events with governed access.              |
| Enterprise evaluator        | Assess data residency, self-hosting, compliance controls, reliability and traceability.  |

# 5. Core user journeys

## J1 — Create company

Sign in → create tenant/company → choose blueprint → create departments and roles → set policies/budget → connect integrations → activate.

## J2 — Build first product

Describe objective → PM decomposes work → designer explores and validates → architect plans → engineers implement in Git → QA verifies → PR/release approval → register assets.

## J3 — Build second integrated product

Agent searches catalog → finds an existing application, API, schema, and owner → verifies freshness and contract → requests scoped project access → integrates via supported API/event contract → tests with non-production data → registers a versioned consumer-to-provider edge and its evidence.

## J3a — Coordinate a breaking change

Owning team proposes a breaking API or database change → platform resolves known consumers → flags uncertainty/unknown consumers → creates migration and contract-test tasks → teams implement compatible changes → verified staging tests run → human approves production rollout → catalog versions and relationship evidence are refreshed.

## J3b — Request a missing capability from another team

Team B specifies a required capability and acceptance criteria → catalog shows no approved interface providing it → Company OS resolves Team A as service owner → Team B creates a cross-team capability request linked to its blocked task → Team A triages, accepts, proposes an alternative, or rejects with reason → if accepted, Team A plans, implements, reviews and publishes a versioned interface → Team B receives approved access, integrates, and runs consumer contract tests → Company OS verifies the end-to-end result and unblocks dependent work. Team B never directly edits Team A's repository or database without a separate explicit ownership/delegation decision.

## J4 — Maintain product

Monitoring detects regression/vulnerability → incident or work item created → agent investigates → proposed fix and tests → approval → release → knowledge refresh.

## J5 — Change provider

Admin changes allowed model/CLI/harness → capability and policy validation → new runs use approved route; historical runs remain attributable.

## J6 — Enterprise installation

Administrator deploys containerized platform → configures secrets, databases, inference endpoints, workers, backups, audit and upgrade policy.

## J7 — Reuse the company design system

Designer discovers an approved product identity and versioned design system → explores multiple appropriate concepts → selects a reviewed direction → frontend implementation uses approved tokens/components → screenshots, accessibility results, and deviations are attached to the release record.

## J8 — Verify an operational claim

Founder inspects a product card → follows repository revision, CI build, signed/identified artifact, staging release and service-health evidence → sees last verification time and unknown gaps rather than an invented “healthy” status.

# 6. Scope by release

| Area       | P0 — Initial product                                     | P1 — Expansion                                   | P2 — Enterprise future                              |
|------------|----------------------------------------------------------|--------------------------------------------------|-----------------------------------------------------|
| Company    | Tenants, companies, departments, roles                   | Multi-company templates, policies                | Advanced organizational planning                    |
| Work       | Native projects/tasks/dependencies/approvals and provider-owned capability requests | Multi-consumer request consolidation, Jira sync | Portfolio optimization |
| Agents     | Model API + one coding harness; bounded runs             | Multiple CLIs, local inference, routing          | Benchmark-based optimization                        |
| Design     | Creative director workflow, design review, visual checks | Reusable design systems, design artifact lineage | Design experimentation and deeper tool integrations |
| Assets     | GitHub inventory, application/API contract catalog, known dependency edges | Build/release provenance, version-aware impact checks, data lineage | Enterprise-wide dependency intelligence and discovery |
| Operations | Execution telemetry, audit, budgets and release evidence | Incidents, maintenance, CI/CD orchestration, change gates | Advanced ITSM, SRE, security operations |
| Deployment | Local Docker and cloud-ready containers                  | Private execution workers                        | Full private/self-hosted installations              |

**Scope interpretation:** P0 is the *first product release*, not Milestone 1. Milestone 1 is a deliberately narrow, working foundation (auth, tenant isolation, company/project CRUD, migrations, tests, local containers). A full two-application migration demonstration is the integrated beta acceptance target after several milestones. P1 is an expansion beyond beta; P2 is a strategic roadmap, not a delivery promise.

# 7. Functional requirements — company and work core

| ID       | Phase | Requirement                                                                                           |
|----------|-------|-------------------------------------------------------------------------------------------------------|
| ORG-001  | P0    | Create and manage tenant-scoped companies and memberships with role-based permissions.                |
| ORG-002  | P0    | Model departments, reporting relationships, agent identities, roles and statuses.                     |
| ORG-003  | P0    | Create objectives, projects, tasks, acceptance criteria, dependencies and assignments.                |
| ORG-004  | P0    | Maintain durable task states: proposed, ready, running, blocked, review, accepted, failed, cancelled. |
| ORG-005  | P0    | Require approval policies for high-risk actions and persist approval evidence.                        |
| ORG-006  | P1    | Provide reusable, versioned company and department blueprints.                                        |
| WORK-001 | P0    | Expose project dashboard, task timeline, execution trace, artifacts and blockers.                     |
| WORK-002 | P0    | Record every work item’s owner, reviewer, source, provenance and outcome.                             |
| WORK-003 | P1    | Support mapped synchronization with external work trackers and conflict policies.                     |
| WORK-004 | P0    | Link requirements, design decisions, changes, tests and deliverable evidence to one project work item. |
| WORK-005 | P0    | A work item cannot become accepted solely from an agent-generated success message.                   |

# 8. Functional requirements — universal agent runtime

| ID      | Phase | Requirement                                                                              |
|---------|-------|------------------------------------------------------------------------------------------|
| RUN-001 | P0    | Separate persistent employee configuration from immutable per-run execution records.     |
| RUN-002 | P0    | Support a model-provider adapter and a sandboxed coding harness adapter.                 |
| RUN-003 | P0    | Enforce per-run time, token, tool, network, and cost budgets.                            |
| RUN-004 | P0    | Support durable dispatch, retries, cancellation, resumable workflows and bounded loops.  |
| RUN-005 | P0    | Normalize run events, tool invocations, outputs, failures and usage metrics.             |
| RUN-006 | P0    | Enforce capability grants before tools execute, not only in prompts.                     |
| RUN-007 | P1    | Add adapters for additional commercial models, open-weight inference, and CLI harnesses. |
| RUN-008 | P1    | Support manual selection, preferred fallback, and policy-constrained routing.            |
| RUN-009 | P2    | Use evaluated quality, latency, and cost signals for intelligent routing.                |
| RUN-010 | P0    | Treat tenant/company/project integrations as a pool of grants; select only compatible, permitted capabilities per task. |
| RUN-011 | P0    | Persist adapter identity, version, model, authorization context and outcome evidence on every run. |
| RUN-012 | P1    | Support customer-hosted outbound-only workers for private repositories and local model inference. |

# 9. Functional requirements — design excellence

| ID      | Phase | Requirement                                                                                                  |
|---------|-------|--------------------------------------------------------------------------------------------------------------|
| DES-001 | P0    | Every UI project must have a design brief, user journeys and explicit acceptance criteria.                   |
| DES-002 | P0    | Creative Director and Product Designer roles must produce reviewable design artifacts before implementation. |
| DES-003 | P0    | Render actual UI in browsers at defined responsive viewports; store screenshots and visual review results.   |
| DES-004 | P0    | Block acceptance on critical accessibility, broken layout, or missing design-review issues.                  |
| DES-005 | P1    | Version design tokens, components, design systems, and reuse across projects.                                |
| DES-006 | P1    | Track design deviations from approved specs and require re-review for material changes.                      |
| DES-007 | P0    | Present at least two materially different creative directions for new UI products, with written design tradeoffs. |
| DES-008 | P0    | Link an approved design revision to its implemented PR and browser-rendered review evidence.                |

Quality rubric proposal: visual hierarchy 20%, usability 20%, creative differentiation 20%, consistency 15%, responsiveness 15%, accessibility 10%. A score threshold is advisory; critical accessibility or functional violations block regardless. Human review remains part of initial release.

# 10. Functional requirements — integrations and enterprise services

| ID      | Phase | Requirement                                                                                              |
|---------|-------|----------------------------------------------------------------------------------------------------------|
| INT-001 | P0    | Maintain integration definitions, connections, encrypted secret references, grants, and lifecycle state. |
| INT-002 | P0    | Support GitHub repository discovery, branches, PRs, and webhook reconciliation.                          |
| INT-003 | P0    | Provide a provider-neutral RepositoryService contract with capability negotiation.                       |
| INT-004 | P0    | Register application APIs and versioned contracts in a company system catalog.                           |
| INT-005 | P1    | Support MCP tool gateway, scoped REST integrations, and event subscriptions.                             |
| INT-006 | P1    | Support external issue tracker and CI/CD adapters with explicit source-of-truth rules.                   |
| INT-007 | P1    | Add read-only/approved database connectors and safe data export workflows.                               |
| INT-008 | P2    | Integrate ITSM, artifact registries, ERP/CRM and enterprise identity systems.                            |
| INT-009 | P0    | Record cross-application consumers, contracts, owners, and compatibility obligations.                    |
| INT-010 | P0    | Provide project-scoped grants for using another application’s published API or test environment.        |
| INT-011 | P0    | Detect and reconcile GitHub webhook duplicates, missed events, and external-state drift.                |
| INT-012 | P1    | Use outbox/inbox and idempotent processing for supported cross-application events.                      |

## 10A. Enterprise Application Lifecycle Intelligence — core product differentiator

The primary managed unit is the **software product portfolio**, not the agent conversation. The platform must register and govern real resources while retaining references to external systems of record. Required typed graph example:

`Objective → Project → Application → Repository → Commit/PR → Build → Artifact → Deployment → Service`

`Application → Publishes Interface (version) → Consumed By Application`

`Application → Uses Data Asset → Owned By Application/Department`

| ID | Phase | Normative requirement | Verification / acceptance |
|---|---|---|---|
| LIF-001 | P0 | Register products, applications, repositories, API interfaces, data assets, owners and environments using stable IDs. | Create and retrieve records with enforced tenant and company boundaries. |
| LIF-002 | P0 | Track source-of-truth provider ID, URL, version, captured timestamp, verification status and classification on every external asset. | Stale/unreachable sources are labeled; no assumed “healthy” state. |
| LIF-003 | P0 | Associate a repository and revision with task outputs, PR, test evidence, design revision and owning application. | From a task, navigate to the exact repository revision and evidence. |
| LIF-004 | P0 | Register a versioned API contract (OpenAPI initially), ownership, allowed environments and required scopes. | A second project's agent can discover contract, version and owner through a scoped catalog query. |
| LIF-005 | P0 | Store explicit consumer/provider dependency edges with interface version, environment and evidence reference. | Second app's integration creates an inspectable, tenant-scoped dependency. |
| LIF-006 | P0 | Compare proposed contract changes against the last published version; flag known incompatible changes and known affected consumers. | Removing/renaming a consumed response field creates a blocking review item; impact is not declared complete if dependency coverage is unknown. |
| LIF-007 | P0 | Record human authorization for cross-project access, including operation, scope, expiration, and revocation. | Unauthorized and expired calls are denied; authorization audit records are present. |
| LIF-008 | P1 | Generate coordinated migration tasks for impacted repositories, owners and contract tests, with reviewable plans. | Approved plan produces linked work, tests and evidence across at least two repositories. |
| LIF-009 | P1 | Ingest build/artifact/deployment metadata and link it to service health, incident history and release approvals. | Founder can trace a deployed revision back to a work item and verification results. |
| LIF-010 | P1 | Reconcile changed API specs, consumers and deployment inventories periodically; mark drift and stale dependencies. | Reconciliation produces explicit discrepancies, never silently rewrites source data. |
| LIF-011 | P2 | Expand to data lineage, broader protocol support, event schema evolution, environment-specific dependency graphs and change simulations. | Contract-based integration tests and lineage benchmark defined before build. |

### 10A.1. Business rules for cross-application access

1. Default integration method is a published API or event contract owned by the source application. Product B must not bypass Product A's business rules by writing directly to Product A's production database.
2. The service owner approves access and may delegate approval by policy. The grant is specific to consumer project, source interface, operations, environment, and duration.
3. Agents use the company Integration Hub to request access, but **the deployed application** uses its own service identity and scoped credentials at runtime. The agent's temporary token is not reused as a product credential.
4. Direct database connections, if supported later, default to read-only replicas/reporting roles and time-bounded query policies; production DDL/DML require exceptional authorization and review.
5. Event consumers must deduplicate messages, handle schema versions, and preserve tenant context; unknown delivery state is reported rather than treated as success.
6. A dependency discovered by inference is labeled *candidate* until verified by a contract, code reference, explicit registration, or runtime evidence.

### 10A.2. Change-impact result contract

An impact check returns: proposed source interface and versions; a compatibility classification (compatible, potentially breaking, breaking, or unknown); **known** consumer applications and environments; evidence and catalog freshness; unavailable/unverified consumer coverage; required tests; migration owners; and approval blockers. The platform must never claim global safety solely because no known consumers were found.

## 10B. Cross-Team Capability Development — mandatory enterprise workflow

**Problem:** discovering Team A's service is insufficient when Team B requires a business capability that the service does not yet provide. AI Company OS must orchestrate the missing work **across owners**. The consumer defines the required outcome; the provider team owns the architecture, repository, database and published interface. Requests can target a REST operation initially, and later an event, reusable library, UI component, data product or other governed capability.

| ID | Phase | Normative requirement | Acceptance evidence |
|---|---|---|---|
| CAP-001 | P0 | Detect and record a missing or insufficient service capability during the consumer team's architecture/integration planning. | Catalog inspection shows that the published contract lacks the required operation; missing functionality is not represented as available. |
| CAP-002 | P0 | Create a structured capability request with requester, provider application, required outcome, data classification, acceptance criteria, priority, and target environment. | Team B submits a validated request linked to its project and blocked task. |
| CAP-003 | P0 | Resolve owning service, department and authorized provider-team queue from the system catalog. | Request is assigned to Team A's queue without granting Team B write access to Team A resources. |
| CAP-004 | P0 | Support provider triage: accept, reject with reason, ask for clarification, or propose an existing/alternative capability. | Decision, responsible actor, reason, timestamp, and policy evidence are persisted and visible to Team B. |
| CAP-005 | P0 | Create an explicit cross-project task dependency from the consuming task to provider implementation and publication. | Team B's integration task remains blocked until required provider deliverables are verified. |
| CAP-006 | P0 | Require provider-owned implementation and review in Team A's repository, including database changes when approved. | Real branch/PR, tests, security/compatibility review and owner approval link to the request. |
| CAP-007 | P0 | Require provider team to publish a verified, versioned API contract and authorized environment endpoint before advertising readiness. | Contract digest, owner, version, test evidence and availability state appear in the catalog. |
| CAP-008 | P0 | Route access grants and consumer implementation to Team B only after the published capability meets requested criteria. | Team B uses a scoped service identity to integrate against the actual API, not Team A's database. |
| CAP-009 | P0 | Verify consumer-side integration and acceptance criteria before closing the request and dependent work. | End-to-end/contract tests pass; both owning and consuming deliverables link to evidence. |
| CAP-010 | P0 | Enforce authorization and immutable audit on cross-team requests, ownership transfers, decisions and release gates. | Attempts by Team B to alter Team A's implementation/repository, approve its own provider deliverable, or bypass grants are denied. |
| CAP-011 | P0 | Support escalation of rejected, unowned, overdue, or mutually blocking requests to a manager/human without automatic unauthorized override. | Blockers show ownership, next action, escalation target, and history. |
| CAP-012 | P1 | Detect potentially duplicate requests from multiple consumers and consolidate provider delivery without merging authorization scopes. | Two consumers share one provider enhancement but retain separate grants and acceptance tests. |
| CAP-013 | P1 | Prioritize requests against provider capacity, service roadmap, budgets and cross-company impact. | Provider PM can negotiate priority and record scheduling decisions. |
| CAP-014 | P1 | Detect repeated capability gaps and propose shared-service or reusable component extraction. | Reuse proposal cites existing requests and human-approved architectural rationale. |
| CAP-015 | P1 | Support multi-stage provider changes, deprecation/version migration and compatibility rollout across multiple consuming teams. | Migration plan maintains old contract until approved consumers complete transition or a policy exception is granted. |

### 10B.1. Request lifecycle and ownership

**draft → submitted → triage → accepted/needs_clarification/rejected → provider_in_progress → provider_review → published → consumer_integration → verified_closed**. Rejected, cancelled and expired requests are terminal unless explicitly reopened with a new revision. Each transition has an actor, expected version, decision rationale and audit event. **“Published” does not mean “consumer integration complete.”**

- **Team B owns:** business need, consuming project, integration acceptance criteria, deployment integration, consumer test result.
- **Team A owns:** service API design, implementation, data model, published contract, provider-side QA and service operations.
- **Company OS owns:** catalog discovery, request routing, work dependencies, policy, notifications, evidence links and escalation.
- **Human/manager owns:** priority conflicts, cross-team authorization exceptions and consequential production approvals.

If Team A rejects an enhancement as unsafe, redundant or out of scope, Team B must receive a reason and an alternative/escalation path. Agents may propose a shared intermediary or new service, but cannot silently duplicate authoritative data or override provider ownership.

### 10B.2. Example acceptance: Team A must enhance Customer Service for Team B

Team B needs customer purchase summaries; Team A publishes only customer profiles. Team B opens a capability request for purchase-summary reporting. Company OS maps the request to Team A, blocks Team B's dependent integration ticket, and records acceptance criteria and permitted data classification. Team A's agents design a safe summary endpoint, implement it in Team A's repository, review privacy/performance, publish OpenAPI version and staging endpoint, and request required approvals. Team B receives project-scoped authorization, calls the new endpoint with its own service identity, completes contract/end-to-end tests, and verifies the requested business outcome. Only then is the cross-team request closed and Team B's dependent task unblocked.

**P0 negative cases:** existing capability found (request not duplicated unnecessarily); provider rejects (no false completion); Team A changes contract after publication (consumer checks invalidated); Team B tries unauthorized provider writes (denied); provider finishes but consumer test fails (request stays open); both teams stall (escalation instead of infinite agent discussion).

# 11. Functional requirements — organizational intelligence

| ID      | Phase | Requirement                                                                             |
|---------|-------|-----------------------------------------------------------------------------------------|
| KNW-001 | P0    | Store company, project, agent, and application knowledge with tenant scoping.           |
| KNW-002 | P0    | Index source-linked documents, decisions, repository references, schemas and API specs. |
| KNW-003 | P0    | Return provenance and freshness indicators with retrieved knowledge.                    |
| KNW-004 | P0    | Record asset relationships: product→application→repository→artifact→deployment.         |
| KNW-005 | P1    | Automatically ingest validated project-completion artifacts and refresh indexes.        |
| KNW-006 | P1    | Identify known downstream consumers before API or schema changes.                       |
| KNW-007 | P2    | Provide advanced dependency traversal, impact analysis and data lineage.                |
| KNW-008 | P0    | Separate authoritative facts, human decisions, derived summaries and agent inferences in storage and UI. |
| KNW-009 | P0    | Retain source URI/revision, capture time, validity/freshness and access classification for retrieved knowledge. |
| KNW-010 | P1    | Refresh or invalidate knowledge automatically on repository/API/release events and report ingestion failures. |

**Memory retrieval policy:** Company knowledge helps an agent *find* a system; it does not authorize the agent *to access* that system. For current transactional data or changes, use approved live APIs. Vector search results always carry source pointers and authorization checks; redacted or revoked sources must not remain retrievable from embeddings or caches.

# 12. Functional requirements — operations and governance

| ID      | Phase | Requirement                                                                                           |
|---------|-------|-------------------------------------------------------------------------------------------------------|
| OPS-001 | P0    | Capture immutable audit events for identity, approval, integration and execution actions.             |
| OPS-002 | P0    | Display run status, failures, budget consumption and action history.                                  |
| OPS-003 | P0    | Require explicit human approval for production deployment, destructive operations and money movement. |
| OPS-004 | P1    | Ingest incidents, test failures, vulnerabilities and operational alerts as work items.                |
| OPS-005 | P1    | Coordinate remediation with verification, rollback planning and change records.                       |
| OPS-006 | P2    | Support enterprise operations dashboards, service ownership and policy attestations.                  |

# 13. System boundaries and service ownership

| Domain                                                   | Authoritative owner        | Company OS responsibility                             |
|----------------------------------------------------------|----------------------------|-------------------------------------------------------|
| Organization, agent identities, objectives, native tasks | Company OS                 | Persist and govern                                    |
| Git commits, branches, PR state                          | Git provider               | Reference, invoke, reconcile                          |
| External Jira issues                                     | Jira / selected tracker    | Map, synchronize where configured                     |
| Artifacts and packages                                   | OCI registry / Artifactory | Track metadata and provenance                         |
| Production application data                              | Owning application         | Discover contracts; access through approved interface |
| Cloud resources                                          | Cloud / IaC system         | Inventory and orchestrate approved changes            |
| Knowledge index                                          | Company OS                 | Derived searchable representation with source links   |

# 14. Domain data model — baseline

Every tenant-owned entity carries tenant_id; authorization checks include tenant and scope. Database migrations enforce referential integrity and tenant-consistent relationships. Sensitive secrets are references to a secrets manager, not plaintext database columns.

| Aggregate    | Primary entities                                                                      |
|--------------|---------------------------------------------------------------------------------------|
| Identity     | tenants, users, memberships, service_principals, roles, permissions                   |
| Company      | companies, departments, agent_definitions, agent_roles, blueprints                    |
| Work         | objectives, projects, tasks, task_dependencies, assignments, reviews, approvals, capability_requests, capability_request_links, capability_decisions |
| Execution    | agent_runs, run_steps, tool_calls, execution_events, usage_events, budgets            |
| Integrations | integration_definitions, connections, grants, provider_capabilities, credential_refs  |
| Assets       | products, applications, system_assets, repositories, repository_revisions, interfaces, interface_versions, data_assets, dependency_edges, builds, artifacts, deployments, releases |
| Knowledge    | documents, document_versions, embeddings, decisions, memory_entries, provenance_links |
| Governance   | policies, policy_versions, audit_events, incident_records                             |

Critical constraints: unique IDs and stable external provider mappings; immutable run/audit histories; optimistic concurrency on mutable work records; task dependency cycle prevention; versioned interface contracts; no cross-tenant foreign keys; encrypted connection metadata where necessary.

### 14.1. Resource identity and lifecycle records

| Entity | Required fields (additional to IDs, tenant/company scope, timestamps) | Key invariant |
|---|---|---|
| `applications` | product_id, owning_project_id, owning_department_id, lifecycle_state, environment_policy | Company-owned logical application persists across repository changes. |
| `system_assets` | application_id?, kind, display_name, external_system, external_id, source_uri, observed_at, status | Unique mapped external identity per provider/scope; observed state is not authoritative state. |
| `repositories` | application_id, provider_connection_id, provider_repo_id, default_branch, visibility | Git provider owns refs and commits. |
| `repository_revisions` | repository_id, commit_sha, recorded_at, source_event_id | Exact immutable Git SHA; not just branch name. |
| `interfaces` / `interface_versions` | owning_application_id, protocol, version, contract_artifact_id, content_digest, published_at, classification | Versioned, immutable published contract snapshots. |
| `dependency_edges` | consumer_application_id, provider_application_id, interface_version_id, environment, evidence_id, confidence_class, verified_at | No cross-tenant edge; self-dependencies prohibited unless explicitly justified; candidate vs verified distinguished. |
| `data_assets` | owning_application_id, schema_ref, classification, data_owner_id, supported_access_methods | Catalog stores schema/metadata, not live customer records by default. |
| `access_grants` | grantor_id, consumer_project_id, target_interface_id, environment, operations, expires_at, revoked_at | Every grant is evaluable and revocable server-side. |
| `builds` / `artifacts` / `deployments` | repository_revision_id, provider_external_id, digest, environment, verification_evidence_id | Deployment cannot be represented as verified without evidence. |
| `change_proposals` | source_interface_version_id, candidate_contract_digest, impact_assessment_id, approval_state | A breaking proposal blocks rollout until policy conditions are met. |
| `evidence_records` | subject_type/id, evidence_type, origin, artifact_uri, hash, verifier_id, observed_at | Evidence is immutable and points to a real source or test result. |
| `capability_requests` | requesting_project_id, provider_application_id, owner_team_id, requested_outcome, acceptance_criteria, environment, status, version, priority | Request belongs to consumer project but provider team owns enhancement decision/implementation. |
| `capability_request_links` | capability_request_id, blocked_consumer_task_id, provider_task_id, dependency_state | No circular dependency or unscoped cross-tenant task link; unblock only on verified prerequisite. |
| `capability_decisions` | capability_request_id, provider_reviewer_id, decision, reason, alternative_interface_id, decided_at | Immutable provider accept/reject/alternative decision and policy evidence. |
| `capability_deliveries` | capability_request_id, provider_repository_revision_id, published_interface_version_id, provider_evidence_id, consumer_evidence_id | Provider completion and consumer acceptance are distinct verified stages. |

For `dependency_edges`, enforce tenant-consistent foreign keys and indexed endpoints; prevent duplicate active edges for the same consumer/provider/interface/environment tuple. For API impact analysis, store both baseline and candidate contract digests. Use migration-reviewed check constraints for lifecycle states rather than unconstrained free text.

### 14.2. Work, asset, and evidence links

Every accepted task may link to design revision(s), code revision(s), CI checks, API contract diff, security and visual review results, PR, and approval. Missing evidence remains explicitly *not available*, never auto-filled by an AI summary. Knowledge graph nodes link to these source records; the knowledge index is rebuilt from authoritative records and does not write back business state.

# 15. Architecture and deployment decisions

| Decision              | Baseline                                                     | Rationale                                               |
|-----------------------|--------------------------------------------------------------|---------------------------------------------------------|
| Architecture          | Modular NestJS control plane + independent workers           | Clear domain boundaries without microservice overhead   |
| Web                   | Next.js / React / TypeScript                                 | Accessible, responsive operational UI                   |
| Persistence           | PostgreSQL + pgvector; object storage                        | Relational source of truth plus retrieval and artifacts |
| Workflows             | Temporal                                                     | Durable execution, retries and recovery                 |
| Execution             | Ephemeral hardened sandboxes; microVM isolation where needed | Untrusted generated code requires stronger boundaries   |
| Models                | Adapter registry; optional provider gateway                  | Model neutrality and policy enforcement                 |
| Local deployment      | Docker Compose with reproducible migrations                  | Low-friction development and test environments          |
| Enterprise deployment | Container images and future Helm packaging                   | Portability without premature orchestration complexity  |

### 15.1. Logical bounded contexts

1. **Company Core:** tenancy, humans, AI employees, departments, objectives, projects, tasks, reviews, and approvals.
2. **Universal Agent Runtime:** durable task dispatch, approved model/CLI/SDK adapters, normalized run events, budgets, and execution evidence.
3. **Enterprise Integration Hub:** adapter registry, connections, capability grants, service identities, webhooks, and secrets references.
4. **Application Lifecycle Intelligence:** portfolio assets, API contracts, dependencies, provenance, change-impact policy, and rollout coordination.
5. **Organizational Intelligence:** company knowledge, source-linked documents, decision records, retrieval, and freshness.
6. **Enterprise Operations:** releases, monitoring, incidents, change records, maintenance workflows, and service health.

Keep the control plane a modular monolith through the first beta. Workers and isolated execution environments are separately deployable. Inter-module calls are explicit; emit durable outbox events for cross-module workflows. External integrations are adapters behind contracts, not core database dependencies.

### 15.2. Reuse versus build: Paperclip decision

Do not fork or embed a competing agent orchestration product by default. Conduct a **timeboxed architecture spike** before finalizing the runtime: (a) a custom worker using Temporal with one model adapter and one coding harness; (b) an optional Paperclip-backed adapter, if its licensing, API, identity, permission, event and workflow semantics permit safe integration. Compare tenant isolation, policy enforcement, durable replay, task ownership, event normalization, evidence, observability, complexity, and upgrade burden. Paperclip is a candidate integration, **not a dependency or presumed missing capability**. Record the choice in an ADR.

### 15.3. Portfolio lifecycle boundary

`Company OS → Task/Policy → Universal Agent Runtime → Authorized CLI/Model/Tools` is the **work-execution** path. `Product B → Product A API/Event` is an **application-to-application** path. An LLM must not sit in the runtime request path merely to fetch a customer order or update a business record. The agent may author and test the integration, while deployed applications communicate through governed service contracts and identities.

# 16. Security and privacy requirements

- SEC-001 P0: Tenant isolation at API, service, persistence, retrieval, and artifact layers; automated negative tests.

- SEC-002 P0: Least-privilege RBAC plus resource-scoped integration grants and time-bounded credentials.

- SEC-003 P0: Vault/secret-manager references, redaction in logs, and credential rotation procedures.

- SEC-004 P0: Sandbox filesystem, network egress, CPU/memory/time quotas and approved tool allowlists.

- SEC-005 P0: Human approval for production changes, destructive writes, financial commitments and sensitive data export.

- SEC-006 P0: Immutable audit trail linking user/agent identity, task, model/harness, tool, target and result.

- SEC-007 P1: SSO/SAML/OIDC enterprise identity, retention policies, backup restore drills and security attestations.

- SEC-008 P1: Prompt-injection-resistant tool boundaries; retrieved text cannot grant permissions.

- SEC-009 P2: Data residency options, private networking, tenant-dedicated workers, compliance evidence exports.

- SEC-010 P0: Deployed application service credentials are separate from agent execution credentials; all cross-project grants are revocable.

- SEC-011 P0: No AI summary, retrieved document, or repository instruction can expand a tool grant or authorize data exfiltration.

- SEC-012 P0: Reject cross-tenant resource graph edges, indirect references, and unauthorized knowledge retrieval; regression-test every access path.

# 17. Nonfunctional requirements and SLO candidates

The following are proposed engineering targets, not validated production commitments. Define a measurement plan and revise after load and threat testing.

| ID      | Proposed target / gate                                                                                   |
|---------|----------------------------------------------------------------------------------------------------------|
| NFR-001 | P0: 100% of tenant-isolation negative tests pass; no known cross-tenant data exposure.                   |
| NFR-002 | P0: 100% of high-risk tool calls pass through server-side policy enforcement.                            |
| NFR-003 | P0: Idempotent workflow retries for external side effects; deduplicate event handling.                   |
| NFR-004 | P0: Automated recovery tests for worker termination and workflow retry.                                  |
| NFR-005 | P0: API p95 \< 500 ms for common CRUD requests under documented local test load (excluding model calls). |
| NFR-006 | P0: WCAG 2.2 AA target for core UI flows, with manual and automated audits.                              |
| NFR-007 | P0: Reproducible local startup and documented one-command verification suite.                            |
| NFR-008 | P1: 99.9% control-plane monthly availability target after operational maturity.                          |
| NFR-009 | P1: Backup restoration objectives and recovery drills defined by deployment tier.                        |
| NFR-010 | P1: Provider outages do not cause silent unauthorized fallback or lost work.                             |
| NFR-011 | P0: Complete audit correlation from user request through agent execution and external Git action. |
| NFR-012 | P0: For registered API dependencies, an intentionally breaking test change identifies every known consumer and explicitly labels unknown coverage. |
| NFR-013 | P0: Source catalog entries expose observed_at, current verification state and external authority. |
| NFR-014 | P1: Reconciliation detects intentionally introduced stale repository or API metadata under benchmark conditions. |

# 18. UX / information architecture

Primary navigation: Company Overview; Organization; Objectives & Projects; Work Queue; Agent Operations; **Product Portfolio**; **System & Dependency Explorer**; Integrations; Knowledge; Approvals; Operations; Settings. Information density must support expert workflows without generic card repetition. Every operational view distinguishes actual state, queued intent, inferred suggestions, and unverified results.

Core screen acceptance: accessible keyboard navigation; responsive desktop/tablet layouts; clear empty/error/loading states; no invented agent activity; provenance links; visible ownership and status; actionable approval details; real execution traces. Product design requires distinct concepts, usability testing, and explicit design-system approval before implementation.

**Purpose-built screens** are:

| Screen | Primary decisions supported | Hard quality rule |
|---|---|---|
| Founder command center | What has shipped, what is blocked, what needs approval, and what it cost | Real observed states only, not fabricated activity. |
| Company/org view | Who owns which company capability and work | Human and agent permissions visible independently of job titles. |
| Product portfolio | Which products exist, where deployed, current verified status, owners | Show last verification and source of truth. |
| Dependency explorer | Which applications use a service/API, and what changes affect them | Typed relations with evidence; candidate relationships visually distinct. |
| Change impact review | Breaking contract? Known consumers? What tests and approvals are required? | Explicit “coverage unknown” warnings and no false global-safe badge. |
| Agent run inspector | What task, model, harness, tools, sandbox, attempts, cost and evidence? | Correlated immutable events; failures and retries visible. |
| Design workspace | What concepts were evaluated, approved, and implemented? | Versioned rendered previews, rationale and visual/a11y findings. |
| Approval center | What specific external change will be authorized? | Target, scope, diff, risk, evidence, reversibility and expiration shown. |

**Design bar:** Before building a major screen, require an information architecture, two distinct concept directions, a selected design rationale, token/components specification, and realistic data. Validate desktop and narrow viewport behavior through screenshots and manual review. Do not use decorative dashboards to disguise missing functionality.

# 19. Primary MVP end-to-end acceptance scenario

**Integrated beta acceptance scenario — Two interconnected products, one founder.** All steps below are required for the P0 integrated beta; they are **not** the Milestone 1 exit gate.

1. Founder creates a tenant/company and two projects, configures role-based agents and an execution budget.
2. Founder connects an approved model/coding harness and a GitHub integration; permission checks succeed and denied actions are logged.
3. The AI product and design roles produce requirements, two design directions, reviewed design artifacts and explicit acceptance criteria for Product A.
4. Engineering runs in an isolated workspace, creates Product A with PostgreSQL persistence, an authenticated REST API, tests, CI evidence, and a reviewable PR in a real repository.
5. QA verifies actual functionality and design evidence; human approves high-risk merge/deployment operations. Product A's application/repository/API version/owner are recorded in the catalog.
6. Founder requests Product B (analytics or customer insights) using Product A's supported API and **not direct writes to Product A's database**.
7. Product B's team discovers Product A's contract and owner, requests a project-scoped grant, implements a real API client, verifies data access in a test environment, and registers a consumer dependency with evidence.
8. A negative test confirms Product B cannot call a forbidden Product A operation or access another tenant's API metadata.
9. Propose a breaking Product A response-field change. The impact review identifies Product B as a known consumer; captures the source and target versions; describes known and unknown dependency coverage; and blocks unreviewed promotion.
10. Generate a migration work item and a failing contract test, then implement and re-test the compatible change with traceable Git revisions and test evidence.
11. Founder sees linked projects, applications, repositories, API contracts, dependencies, PRs, approvals, test results, observed status and costs in one workspace.

**Second mandatory P0 scenario — Capability missing:** Team B asks for purchase summaries but Team A's current API exposes only customer profiles. The platform creates a cross-team capability request, routes it to Team A, blocks the dependent Team B work, and records a provider decision. Team A extends its own service and publishes a verified versioned endpoint; Team B obtains a scoped grant, integrates and passes consumer tests. Demonstrate that the request cannot close while the consumer integration fails, and that Team B cannot bypass Team A ownership. A rejected request must show a reason and escalation path without falsely unblocking work.

**P0 acceptance standard:** Actual source-controlled changes, persistence, genuine integration requests, executable tests, tenant isolation, server-side permission checks, and records with source evidence. No simulated progress or agent-declared success may count as a completed step.

**Benchmark variant:** Run this same scenario with Paperclip (configured with reasonable plugins/connectors) and record how much custom glue, orchestration, and manual intervention it requires. Results—not feature-list assumptions—inform competitive positioning.

# 20. Delivery roadmap and release gates

| Milestone               | Deliverable                                                    | Exit gate                                                  |
|-------------------------|----------------------------------------------------------------|------------------------------------------------------------|
| M0 Product/architecture lock | v0.3 PRD review, threats, ADRs, architecture contracts, two-app and missing-capability acceptance specs, concept designs | Unresolved blockers named; requirement-to-test matrix approved |
| M1 Foundation           | Repo, auth, tenants, companies, projects, database, CI, Docker | Local startup; tenant isolation and CRUD integration tests |
| M2 Application catalog  | Product/app/repo/API/data-asset registry, contract versioning, provenance | Two registered systems with ownership, source and verified catalog discovery |
| M3 Agent execution      | Model gateway, worker, durable workflow, run events, policy/budgets | Recoverable bounded run with denied-tool and cancellation tests |
| M4 Design + engineering | Creative Director workflow, browser visual QA, GitHub, coding harness, isolated PR/test loop | Reviewed design implemented in real code with reproducible PR evidence |
| M5 Reuse + impact       | Project grants, Product B API integration, dependency edges, provider-owned capability requests, contract diff and impact review | Both existing and missing-capability cases work; breaking change identifies known downstream and blocks unsafe promotion |
| M6 Beta reliability     | Approval center, telemetry, reconciliation, security review, backup/restore, failure injection | Repeatable complete acceptance scenario with attributable costs and test evidence |

**Release sequencing:** M1 should stand alone as a usable company/project foundation with no fake AI-run demo. M2 creates the distinctive application data model early. The runtime is added only after identity, policy, tenant, and asset foundations exist. M6 validates the integrated product; later P1/P2 capabilities remain outside beta scope.

# 21. Quality gates and verification strategy

- Architecture: ADR required for major boundary, security, storage and execution decisions; review for coupling and migration path.

- Code: strict TypeScript; lint/format; dependency and secret scans; unit tests and meaningful integration tests.

- Database: reviewed migrations; tenant isolation tests; migration rollback or forward-fix plan; backup checks.

- API: OpenAPI validation; negative authorization tests; contract compatibility tests.

- Agent runs: bounded budgets, deterministic event persistence, cancellation, retry and failure injection tests.

- Design: approved brief and prototype; rendered screenshot review; accessibility, responsive and interaction checks.

- Supply chain: pinned image versions, vulnerability scans, artifact provenance, least-privilege CI.

- Release: staging verification, human approval for production, rollback plan, observability checks.

- Application lifecycle: catalog entries must point to actual source records; contract versions must be content-addressed; dependency edges must be tenant-safe and evidence-linked.

- Cross-project: run a negative permission test and an intentional breaking-contract test with two separate repositories before accepting the integrated beta.

- Competitive benchmark: record the same scenario executed with Paperclip, including setup time, manual interventions, custom code, false-completion claims, and recovery.

# 22. Metrics and product success criteria

| Metric                        | Definition                                                    |
|-------------------------------|---------------------------------------------------------------|
| Accepted work completion rate | Accepted deliverables / attempted tasks, with evidence        |
| Human intervention rate       | Runs requiring correction or escalation / total runs          |
| Cost per accepted deliverable | Model + infrastructure + tool cost / accepted outputs         |
| Cycle time                    | Request accepted → verified deliverable                       |
| Change failure rate           | Releases requiring rollback or emergency remediation          |
| Cross-project reuse rate      | New projects reusing existing approved services or components |
| Design acceptance rate        | Design artifacts passing review without critical issues       |
| Security incidents            | Confirmed policy violations, unauthorized actions or exposure |
| Founder activation            | Company created + first real project deliverable accepted     |
| Catalog coverage              | Registered production apps with owner, repository and published contract / eligible applications |
| Dependency evidence coverage  | Verified edges / all registered dependency edges, with unknown coverage tracked separately |
| Breaking-change detection     | Known-consumer breaking changes correctly flagged / seeded breaking changes |
| Traceability completeness     | Accepted deliverables linked to requirement, revision, checks and approval / accepted deliverables |
| Operations outcome            | Verified maintenance fixes / attempted maintenance tasks, with post-release regression results |
| Cross-team capability lead time | Request submitted → provider capability published → consumer integration independently verified |
| Provider enhancement acceptance | Provider-owned changes passing provider tests and consumer contract checks / accepted enhancement requests |
| Blocker resolution correctness | Blocked consumer work unblocked only after all required provider and consumer acceptance evidence is present |

**Evaluation discipline:** Create a versioned benchmark corpus with two interconnected applications, seeded API/schema changes, permission-negative cases, and intentionally stale catalog entries. Separate agent-model performance from platform correctness. Track false positives and especially false negatives in impact detection. No target is marketed as achieved without measurement.

# 23. Commercial and deployment model

Hypothesis: SaaS subscription plus metered agent execution and infrastructure; BYO-model credentials as an option. Initial ICP: **technical solo founders managing multiple software products**, followed by small agencies and product studios. The purchase outcome is reduced coordination and operations overhead across a software portfolio—not merely more AI employees. Enterprise tier may offer private execution workers, self-hosted installation, SSO, policy controls and audit exports. Pricing and willingness to pay require customer interviews and measured unit economics before commitment.

**Positioning validation:** Prospects should understand the distinction between “manage AI agents and tasks” and “build, connect, ship, and maintain multiple software products with traceable ownership and safer changes.” If a demo does not convey that distinction, revisit message and scope before adding more agent features.

# 24. Risks, dependencies and mitigations

| Risk                             | Mitigation                                                            |
|----------------------------------|-----------------------------------------------------------------------|
| Agent output quality / AI slop   | Independent acceptance, test evidence, design review and human gates  |
| Integration sprawl               | Provider-neutral contracts; limit supported adapters initially        |
| Security of generated code       | Hardened ephemeral execution; constrained network and secrets         |
| Unbounded cost                   | Budgets, quotas, cancellation and explicit approval thresholds        |
| Stale organizational memory      | Provenance, versioning, refresh and source-of-truth links             |
| Provider terms and CLI licensing | Review commercial/automation terms per adapter; support approved auth |
| Operational complexity           | Modular monolith and managed services before microservice expansion   |
| Overbuilding enterprise clones   | Integrate specialist systems; own only differentiating workflows      |
| Vendor lock-in                   | Portable resource identities, adapters and data export paths          |
| Duplicating Paperclip's core    | Keep runtime replaceable; benchmark before building overlapping features |
| False-negative change impact    | Unknown-coverage warnings, contract tests, human release gate |
| Unverified assets or relationships | Provenance, authority references, freshness, verification state |
| Accidental production data access | Environment-scoped grants, app service identities, read-only defaults |
| Multi-product data inconsistency | Separate systems of record; versioned APIs/events and sync contracts |

# 25. Open decisions requiring founder validation

- Initial target: technical solo founder only, or small development agencies as co-primary segment?

- Initial authentication: managed OIDC provider or self-hosted identity for local deployments?

- First coding harness: OpenCode, Codex CLI, or Claude Code, subject to licensing and integration tests?

- First model integrations and whether customer-owned API credentials are mandatory?

- Initial deployment posture: development-only local Docker or supported single-host production install?

- Initial design-tool strategy: browser-rendered React prototypes vs external design-tool integrations?

- Scope of P0 company blueprints and which roles must be real executors versus configuration?

- Data retention, compliance markets, and minimum supported customer environments?

- Release approval ownership and default budgets for high-risk operations?

- Does the initial buyer need a company-wide portfolio catalog more urgently than an agent workforce dashboard?

- What minimum catalog freshness SLA and level of verification are needed for trustworthy dependency warnings?

- Which contract formats are essential beyond OpenAPI (AsyncAPI, protobuf, GraphQL)?

- Should Paperclip be available through an adapter, should the runtime be custom, or both? Decide from a technical spike.

- What exact evidence is mandatory before a production release: CI checks, visual review, contract tests, signed artifacts, human approval?

- What customer data must never reach commercial model providers by default?

# 26. Immediate next deliverables

Before writing application code: approve this PRD baseline; produce architecture diagrams, threat model, ADRs, module contracts, normalized schema/ERD, detailed M1 stories, wireframes and a traceability matrix from requirements to tests. Then implement the smallest executable vertical slice: authenticate → create company → create project → authorize and persist → verify isolation.

Change control: future features enter a versioned backlog with owner, rationale, dependency, priority and acceptance criteria. Do not silently expand P0 scope.

# 27. Forward-compatible enterprise roadmap — explicit boundaries

The one-person software company is the starting business, not the architectural ceiling. New enterprise capabilities should enter through service contracts, policies, and agent/workflow templates without duplicating specialized software.

| Enterprise service | Company OS owns | External authority / adapter strategy | Timing |
|---|---|---|---|
| Work and portfolio management | Objectives, agent-ready tasks, approvals, evidence, dependencies | Jira/Linear/Azure Boards with deterministic sync conflict rules | P1 |
| Source control | Repo catalog, ownership, PR policy, code and run evidence | GitHub first; GitLab/Azure Repos later | P0/P1 |
| CI/CD | Quality/release gates, approvals, traceable build states | GitHub Actions first; GitLab CI/Azure Pipelines later | P0/P1 |
| Artifact registries | Artifact identity, digest, provenance, downstream use | OCI registries, JFrog Artifactory, GitHub Packages | P1/P2 |
| ITSM and incidents | Incident routing, maintenance tasks, change approval | ServiceNow/Jira Service Management | P1/P2 |
| Observability | Company-level service health, incidents, operational evidence | OpenTelemetry, metrics/log/APM providers | P1 |
| Data and business services | API/data catalog, policy, dependency, safe access | Owning apps' APIs/events/databases, SaaS connectors, MCP | P0–P2 |
| Finance/sales/marketing | Goals, permitted workflows, approvals, accountability | ERP/CRM, billing, analytics, email | P2 |
| Deployment | Worker/container contracts, environment policy, portability | Local Docker, private workers, later Helm and cloud | P0–P2 |

### Enterprise lifecycle principles

- **One logical control plane** serves multiple companies and independently scheduled agent/worker pools; don't create an OS process per agent.
- **Company-managed tools, not copies of everything**. Every specialist provider has explicit authority, interface version, and failure behavior.
- **Models and harnesses stay replaceable**. Company/project/agent grants and compatibility requirements constrain routing. A private/local-only policy cannot silently fall back to cloud inference.
- **Application credentials differ from agent credentials**. Temporary tool access never becomes deployed service identity.
- **Operations continue after delivery**. Later releases monitor services, create incidents, remediate vulnerabilities, run contract checks, and refresh knowledge, with human oversight for high-risk actions.
- **Portability is designed early**. Stable resource identities, database migrations, object-store abstraction, secrets indirection, and versioned container workers preserve future self-hosting.

# 28. Requirements-to-test traceability and approval gates

| Outcome | Related requirements | Acceptance evidence | Release |
|---|---|---|---|
| Founder can create isolated companies and projects | ORG-001–005, SEC-001, NFR-001 | Authenticated API tests, cross-tenant denial tests, DB constraints | M1 |
| Catalog accurately represents two apps | LIF-001–005, INT-004, KNW-002–004, KNW-008–009 | Real repo/API entries, owner, source, revision, verified catalog discovery and edge | M2/M5 |
| Agents perform real authorized work | RUN-001–006, RUN-010–011, SEC-002–004 | Isolated run, denied tool, event trace, budget/cancel/retry tests | M3 |
| Designs meet an approved quality bar | DES-001–004, DES-007–008, NFR-006 | Two concepts, approval, rendered screenshots, responsive/a11y findings | M4 |
| Engineering produces reviewable deliverables | LIF-003, WORK-004–005, INT-002–003 | Git branch, PR, tests, design link, audit and CI evidence | M4 |
| Product B safely reuses Product A | LIF-004–007, INT-010, SEC-010–012 | Approved API call, denied-call test, verified dependency edge | M5 |
| Breaking changes are caught before release | LIF-006, NFR-012, KNW-006 | Seeded incompatible contract diff, known consumers, unknown coverage, blocking review | M5 |
| Missing service capability is developed by its owner | CAP-001–011, LIF-004–007, INT-010 | Team B request and blocked task; Team A decision, code/contract/test evidence; Team B scoped integration and verification | M5 |
| Platform recovers and stays auditable | OPS-001–003, NFR-003–004, NFR-011 | Restart/retry tests, immutable trace, approvals, spend, source/evidence links | M6 |

## Approval checklist before code

- [ ] Founder accepts **application lifecycle intelligence** rather than generic orchestration as the initial strategic focus.
- [ ] Product team approves the technical solo-founder persona and two-product scenario.
- [ ] Engineering signs off on asset ownership, source-of-truth boundaries, API/data permission model, and upgrade strategy.
- [ ] Security approves human/agent/service identity separation, tenant threat model, sandbox policy, and approval gates.
- [ ] Design approves a product-specific UX direction and evidence-based review process.
- [ ] Competitive spike will test rather than assume Paperclip capability differences.
- [ ] M1 scope is frozen separately from the integrated beta requirements.

## Evidence and revision limitations

Competitive notes use public Paperclip material reviewed on 15 November 2026; the product can change. Documentation cannot prove a capability is absent. No proposed feature in this PRD is claimed to be implemented in AI Company OS. Performance, delivery, pricing, licensing and business targets are hypotheses pending tests and approval. This is the v0.3 baseline, not a security certification or enterprise SLA.
