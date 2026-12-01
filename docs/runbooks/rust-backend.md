# Rust backend migration

The Next.js frontend calls the Rust HTTP API. The API owns the nine periodic jobs formerly run by NestJS. The regular worker launcher starts the Rust Temporal host, and the private-worker image starts the Rust private worker. The NestJS application and its reference test package have been removed. Historical comparisons below describe the implementation at the time of each migration.

## HTTP cutover verification

The route test sends a request for every registered method and path to the native listener, then checks its matched-route metrics against the registry and OpenAPI document. All 357 pairs matched. The last four ports were interface version publication, change simulation, change proposals and pull-request impact checks. Manual company reconciliation had already been migrated.

The contract and publication tests verify that moving a registered specification to another file in the same repository invalidates evidence, even at the same commit. A move during a provider read requires a new check. Historical approval digests remain readable. A compatible publication can proceed while another transaction holds the transitive asset graph locked. The work-queue comparison also passed across two tenants with 3,000 pending approvals.

The production package compiled its optimized Rust executable and served both health listeners. The workspace unit suite passed 2,451 tests across 107 files. One optional test requires a live OpenAI credential. The Rust workspace tests, Clippy with warnings treated as errors, workspace type checks, and 54 native dispatch, cancellation and recovery checks also passed.

Chromium followed 67 signed-in tenant views and tabs without a page exception. A separate coding journey used Keycloak, PostgreSQL, Temporal, Ollama, Docker and a disposable local Git repository. Two users reviewed a design, the model made a code change, the worker published a local pull request and the reviewer refreshed its evidence at the published head. Run that journey with `pnpm test:e2e:coding-local`. Set `AICOS_E2E_PRIVATE_WORKER=both` to exercise both hosted and private Rust execution in the coding fixture. The regular Playwright suite uses the Rust API and the hosted Rust worker. Run it with `pnpm test:e2e`.

Ten completed browser runs on macOS arm64 recorded 179 passing cases. The first run had 17 enabled cases. The next nine included an independent design-approval case and passed 18 each. The provider-dependent coding case ran separately against local Git. Incomplete attempts during a dependency reinstall and a period of database saturation were excluded. The inspector now waits for an outstanding refresh and pauses polling in a hidden tab.

After deleting the NestJS application source and compiled JavaScript, ten fresh Chromium sessions completed login, tenant creation, company and project creation, cross-tenant isolation and an edit conflict against the optimized release binary. All ten passed with zero retries or skips. Earlier cross-server fixtures were subsequently migrated to the native listener.

A fresh checkout installed the API's production dependencies offline. That release served both health listeners and checked valid and invalid OpenAPI documents. The current release performs that validation entirely in Rust. The installation could not resolve NestJS or the reference package from the API.

The serial database, security, migration and contract run covered 292 files. It recorded 2,594 passes, 13 skips and one live Ollama fallback failure. The model reached its output limit on an unspecified task. Giving the fixture a concrete availability question preserved the original limits and assertions. The complete 21-test routing file then passed, including three additional successful repetitions of the fallback case. Together, the full run and corrected suite cover 2,595 passing cases and 13 skips.

## What runs in Rust today

| Capability                          | Entry point                                                                           | Compatibility evidence                                                                                                                                                                                                                      |
| ----------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Database upgrades                   | `pnpm db:migrate` and the database package's migration adapter                        | The Rust runner embeds all 142 SQL migrations, shares the original advisory lock and Kysely ledger, and handles upgraded, empty and partially migrated databases. The migration suite covers concurrent startup and transactional rollback. |
| Vault encryption and rotation       | API and worker vault operations through the native binding, and `pnpm secrets:rotate` | Historic Node ciphertext fixture, authenticated row binding, tamper rejection, rotation, and integration tests that retrieve secrets after rewrapping.                                                                                      |
| Tenant permissions                  | `@aicos/authz` delegates decisions to Rust                                            | The permission matrix exercises all 42 actions for each of the five roles.                                                                                                                                                                  |
| Signed pagination and rate limiting | API cursor codec and per-process rate limiter                                         | A historical Node cursor is accepted and encoded byte-for-byte. The rate limiter tests exercise independent callers and window reset.                                                                                                       |
| Sandboxed execution                 | Hosted and private worker sandbox entry points                                        | Real Docker isolation, startup cancellation, lease loss, and timeout tests exercise the native supervisor.                                                                                                                                  |
| Durable private-worker stop reports | The private worker writes, scans and removes files through the native binding         | Restart, lost acknowledgement, refusal, cross-pool isolation, original Node file compatibility and concurrent capacity checks.                                                                                                              |
| Standalone HTTP server              | `aicos-api`, started by the regular API package                                       | The identity contract suite compares the running Rust and NestJS servers against the same disposable PostgreSQL database and real Keycloak tokens.                                                                                          |

Hosted and private workers use Rust to hash files and apply exact, revision-checked text replacements. File revision checks pin each directory while walking the workspace, reject symlinks and hash large files incrementally. Tests cover multibyte offsets, byte order marks, overlapping matches, private-job size limits, refused operations and rebuilds.

Hosted and private workers pass immutable repository archives to Rust for validation and extraction. Rust validates gzip integrity, archive member types and relative paths before installing a completed directory. Extraction uses the worker host’s tar implementation for platform-specific metadata, executable modes and timestamps. Tests cover regular files, hard and symbolic links, damaged gzip trailers, mutation of the caller’s buffer, and preservation of existing files on rejection.

The native HTTP middleware applies the configured browser origin allowlist, handles preflight requests and enforces the JSON size limit after decoding gzip, Brotli or deflate. Contract tests compare parser errors, CORS headers and compressed creates with NestJS.

The Rust API serves internal readiness, liveness and Prometheus metrics on a separate loopback listener. Both APIs use the same Rust counters, histograms and gauge renderer. When the database times out, liveness and request metrics stay available and readiness returns 503.

The standalone server implements all 357 method/path pairs in the current API route registry. It serves liveness, caller identity, tenant lookup and tenant creation. It serves company and project detail, list, create and update routes. Company and project creates replay across both servers using the same normalized body and user key. Concurrent first-project requests serialize on the original company lock. The two lists accept existing scope-bound cursors and return the same next-page tokens. The read routes preserve ETags and conditional responses. Company and project PATCH requests enforce version preconditions and commit their audit and outbox entries with the change. A syntactically valid version larger than a PostgreSQL integer now consistently produces the stale-version response on both servers. Tenant creation writes membership, audit, outbox and replay data in one transaction. The contract tests retry creates across both implementations and race concurrent requests with the same key.

Rust serves all 19 work-queue kinds and resolves the current action for a recorded browser notification. Queue tests exercise role and tenant visibility, company and project filters, duplicate suppression, ordering and continuation tokens. Notification tests use the subscriber's identity and verify that reassignment, correction, resolution or a later episode closes an old link. The queue run passed 355 tests across 41 suites. Seven notification-action suites passed 47 tests, and a separate 12-suite run passed 133 tests with delivery-history comparisons. These runs overlap.

Rust compares OpenAPI, AsyncAPI and JSON Schema event contracts for compatibility. It resolves local references, identifies affected operations and messages, accounts for cyclic schemas and preserves the severity and order of reported changes. Rust also validates event schemas and summarizes AsyncAPI channels. The TypeScript controllers call these functions through the native addon. Ten integration suites passed 103 tests across publication, impact checks, proposals, simulation and knowledge ingestion. In a separate comparison, 1,800 generated baseline and candidate pairs returned the same complete report as the previous implementations.

Rust runs manual company reconciliation, compares registered source files with their published contracts, refreshes stale provider observations and records drift, knowledge changes and the run receipt. The manual endpoint and the existing scheduler share finding fingerprints and serialize updates to the same company's findings. Five integration suites passed 45 tests, including a race between the Rust and NestJS endpoints on the same newly detected discrepancy.

Rust validates AsyncAPI 2.0–2.6 and 3.0 documents submitted for publication or impact analysis. Its results matched the previous validator on 1,260 valid and malformed JSON inputs. The catalog unit suite passed 62 tests and six publication and impact integration suites passed 46 tests.

Rust validates OpenAPI 3.0 and 3.1 contracts offline and renders structural errors with JSON source excerpts. It checks server templates, security schemes, operations, parameters, responses and scoped local references, including recursive schemas. Live HTTP endpoints and the native addon call the same validator. The pinned JavaScript parser is a development-only oracle. Across 4,586 generated contracts, acceptance and complete error text matched, including malformed percent-encoded pointers. Each reference projection has a 16 MiB work budget, a depth limit of 160 and a limit of 128 pointer redirections. Shared nested component schemas can remain references because their declarations are checked independently. Documents that still exceed these limits receive a validation error.

Rust orders active consumer pins, selects comparisons within the per-interface and per-request budgets, and computes the evidence digest used to recheck a prior publication approval. The native functions matched the original ordering, budgets and hashes in 500 generated configurations. Nine integration suites passed 85 tests, including publication gates, pull request checks and worker publication limits.

Rust now publishes interface versions, simulates candidate contracts, records change proposals and checks pull-request impact. The native routes use the same consumer pins, approval evidence and transaction boundaries. The default browser suite starts the Rust API. Workflow histories and test-only provider fixtures are retained for compatibility checks.

Rust handles human task transitions, including acceptance, rework, cancellation and release of dependent runs. An acceptance records the reviewer's evidence, criterion assessments and pull request observation in the same transaction. A failed knowledge-summary write preserves the decision and records a recoverable ingestion failure. Sixteen integration suites exercised the Rust endpoint, compared persisted receipts through both APIs, and covered competing knowledge corrections, stale CI observations and continued work.

Rust accepts GitHub webhooks. It verifies the signature over the original payload with the connection’s secret, deduplicates deliveries, and records tracker, deployment and pull request refresh hints in the same transaction. Five integration suites covering these paths and incident intake passed all 100 tests.

Rust handles GitHub issue linking, task synchronization and conflict resolution. A retried create replays the link across both servers. If two requests open issues concurrently, the extra issue is closed as not planned and recorded in the audit log. Manual sync records provider failures and enforces the current conflict policy and task version. Five tracker and provider suites passed all 49 tests.

Approval decisions run in Rust under a row lock. They recheck the active policy, membership, separation of duties, contract evidence, named CI runs, merge mode and staging evidence before recording a vote. Six approval and release suites passed 77 tests, including execution of a Rust-approved request by the existing server.

The pull request refresh reads the head again after paging check runs. If the head moves twice, the checks are unavailable for that observation. A slow refresh cannot overwrite a newer read. Rust records state changes, CI evidence and stale repository knowledge within the winning transaction. The refresh, webhook reporting, knowledge, required-check and CI coverage suites passed 47 tests, including reusing native evidence on a subsequent TypeScript refresh.

The Rust API selects a repository baseline, requests a check on the selected hosted or private worker, and atomically replaces a past-deadline check. Selection reports the latest check for the repository and pool, the observed provider head, and whether that result is current. The baseline, recovery, repository verification and dispatch recovery suites passed 24 tests. The two baseline suites also passed all 13 tests with byte-for-byte selection and ETag comparisons, including a log clipped inside a UTF-16 surrogate pair.

Rust accepts direct task-run starts, rechecks the current authorization and pinned repository inputs, and records the run, task transition, and durable dispatch in one transaction. Repeating the same request across the two servers replays the original response. Six suites passed 46 tests covering hosted and private workers, concurrent starts, inherited files, tested commits, monthly spend and worker compatibility.

Rust handles explicit dependency removal and capability delivery. Both paths recheck any advance run authorization when a dependency clears, record the outcome and dispatch committed work. Four suites passed 37 tests covering dependency release, readiness and publishing. Five suites passed 79 tests covering delivery receipts, reuse, design review and run intent release. The two groups share the run intent suite.

Members can request database exports through Rust and replay that request through NestJS. Owners and admins can revoke approval requests in Rust, including while another server is executing the request. The integration, approval revocation and reuse portfolio suites passed 53 tests. The tracker suite passed 23 tests covering issue links, conflict history and edits to conflict policy.

Rust serves the draft list and complete draft, including pinned requirements, successor amendments, objective confirmations, pool and cancellation charges. A person can confirm an objective revision or cancel generation under the same database lock the worker takes before a paid call. Four planning suites passed 39 tests. The objective scope review suite passed another 13 tests covering authorization, stale revisions, locked scope and confirmation history.

Rust also edits draft tasks, records requirement successor mappings and applies selected tasks. Applying creates the tasks, dependencies and requirement trace links in one transaction. Three suites passed 35 tests with these writes on the native listener, including replay through NestJS, cycle detection, stale objectives, invalid mappings and atomic refusal.

Rust previews planning eligibility, creates drafts and retries failed drafts. Creation locks the objective and project, snapshots the selected requirements and commits the workflow dispatch record with the draft. The native dispatcher starts the pinned planning workflow on its persisted queue. The regular API scheduler recovers overdue handoffs with `aicos-api reconcile-plan-dispatches`. Four integration suites passed 48 tests covering real Temporal starts, failed or ambiguous dispatch, private pools, competing retries, spend checks and tenant boundaries.

Rust serves plan launch history and previews the employee, repository and tested revision for each task. Launching an applied draft checks every selected task version before it starts any work. A refused item rolls back to its savepoint, including a proposed repository attachment. The other items can start immediately or retain a one-shot authorization until their dependencies clear. The read and baseline suites passed 26 tests. Five launch and authorization suites passed 29 tests, including mixed-runtime idempotent replay, stale provider heads and concurrent launches. These are migration checkpoints. The ten full acceptance runs follow the backend cutover.

Rust compares deployments using the configured local Git repository or GitHub connection. The release comparison suite exercises both providers, exact pull request matches, pagination, unknown revisions and tenant isolation (12 tests).

Rust records post-release checks, attaches or withdraws evidence links, and shows which check decides the release. A failed check can be answered with a remediation task or a rollback to a specific earlier build. Seven integration suites passed 60 tests covering corrections, staging invalidations, competing responses, exact artifacts and tenant access.

The native deployment trace follows the recorded artifact and repository relations, matches the deployed revision to tracked pull requests, and includes task evidence, tests, design approvals, staging evidence and GitHub status reads. Five suites passed 54 tests, including comparison of the full trace against the original API.

Rust synchronizes GitHub Actions builds and loads CI attempt history for builds and deployments. It preserves recorded terminal outcomes and artifacts, including when a concurrent load identifies a legacy row. A partial listing, provider refusal or spent request budget remains visible. Four release and provider suites passed 45 tests against the native routes.

The run finder filters by title, project, state, recorded stop cause and final test result in Rust. Five suites compared the complete result, pagination cursor and ETag against the existing server (28 tests), including sparse event sequences and citations from the run inspector.

The Rust API previews and settles ambiguous model-spend holds using the original endpoint version and a fresh provider receipt. The settlement rechecks the endpoint under lock and uses the ledger’s existing atomic settlement function. Both receipt suites passed 21 tests covering month rollover, overrun, duplicate receipts, replay, changed endpoints and a concurrent worker settlement.

The Rust API traces requirements through linked work, reviewer citations and criterion assessments. It lists carry-forward candidates, carries eligible tasks to a successor, and creates follow-up tasks with provenance. Four integration suites compared the native reads against the existing API (27 tests). Both write suites also passed against Rust (13 tests), including concurrent changes to tasks and requirements and cross-server idempotency replays.

Interface change proposal lists, details and review decisions run on the Rust API. Both servers lock the proposal before a decision, so two reviewers submitting the same version produce one decision and one event. The reuse and publication suites passed 27 tests, including historical proposals, comparisons across pinned versions, the publication gate and a mixed-runtime review race.

Rust handles plan review, handoff, answer and return, and personal queue dismissal. The handoff, answer and queue suites passed 34 tests against the native listener. They compare review contents and ETags, race competing reviewers, suspend recipients and verify that a dismissal applies only to that person and assignment.

The full Linux ARM64 checkpoint at `f682d6b` passed the unit, database and browser suites. The database run passed 2,582 tests and skipped 17. Chromium passed 15 and skipped three. This was an intermediate migration checkpoint.

The native API serves tenant audit history, monthly usage, cost per accepted task, project spend-target changes and outstanding holds. Both servers use the same project lock for the first target update. Real ledger tests compare summaries before and after a settlement, trace charges to individual attempts, and walk equal-timestamp holds across accounting months using the same signed cursors.

Rust reads and changes hard project spend limits under the same monthly ledger lock as reservations. The API reports legacy work, charges, holds, deferred activation and the available balance. It uses the shared Rust Temporal client to observe spend-ledger workers. Poller observations are cached for ten seconds per API process. Tests use a real worker on the dedicated queue, a legacy worker and an unavailable Temporal endpoint.

The Rust API lists and updates company approval policies, lists approval requests, shows a request's decision history and serves the tenant approval center. Reads consider the requesting person, the originating run, the policy version of each vote and whether another eligible approver is active. Both approval centers order simultaneous items by id. The operations summary combines seven-day execution data with 30-day reliability metrics and counts pending approvals without loading every decision or target.

Rust also serves signal source registration, listing and disablement, signed webhook intake and member signal reporting, queues, details, triage and closure, change-record reads and writes, company operations settings, service ownership, on-call assignments and policy attestations. Both servers share idempotency records for reports, registrations and attestations. Signed intake verifies the timestamp and exact decompressed body under a 256 KiB limit, resolves an environment or vault credential within its tenant and records the service principal. An open signal deduplicates by sender and external id. A recurring closed signal links to its prior occurrence. A competing report of a different kind receives a conflict. Task creation uses the application and severity threshold, and leaves reporter-controlled titles and details on the signal. Direct changes observe separation of duties, versioned state transitions and verification evidence. High-risk approvals still execute through the approval center. Incident integration tests exercise tenant isolation, recurrence, evidence links and version conflicts against the same database.

Rust serves agent creation, configuration, retirement and reporting lines, company execution policies and model endpoint registration and updates. Both APIs recognize the same create keys, company-specific tool grants, private worker pool eligibility and endpoint credential references. Existing runs retain the agent configuration originally recorded. The routing integration suite runs a real worker against policies, agents and endpoint prices saved through Rust.

The native task run preview checks task dependencies, employee status, current worker-pool releases, ledger workers, effective tools, model routing, available spend and repository verification. When a person chooses files from an earlier attempt, it validates the source manifest and checks whether the private worker can carry the files and deletions. Both APIs select the same first blocker when dependencies have identical creation times.

Task run authorizations can be created, replaced, renewed and cancelled through Rust. Rust locks the task before reading the pending authorization and rechecks the employee, expiry, pinned source files and execution terms. Renewal changes only the expiry. Tests race renewal with cancellation, replacement and dependency clearance, and exercise legacy dispatch consuming an authorization saved through Rust.

Rust verifies local Git repositories against the configured root and GitHub repositories through an active connection of the same company. Both read the default branch and its commit. Integration tests use a real local Git repository and a local HTTPS fixture for GitHub metadata, branch reads and missing repositories. The provider result, audit event and outbox event commit together.

The native API creates, lists, reads and updates company objectives. Existing project links, task counts, status transitions, active owners, idempotency keys and version ETags are shared with NestJS. The integration tests create an objective through Rust, replay its request through NestJS and compare the populated project detail across both servers.

The Rust API searches task dependency candidates across projects in the same company and records new dependencies with their audit and outbox events. Both APIs share signed cursors and idempotency keys. The integration suite compares paged responses, literal wildcard searches, cycle and duplicate failures, and Unicode validation at the contract limits. Removing a dependency can release an advance run authorization through the same Rust dispatch path.

The member directory and invitation lifecycle also run on the native server. Tests compare owner and auditor visibility of suspension and reinstatement reasons, outsider rejection, status-filtered pagination, and invitation issue, redemption and revocation across both runtimes. The invitation code is returned once and the database stores its SHA-256 digest. Owners can preview and apply suspensions and reinstatements in Rust. Previews include named reviews and held plans. Both servers serialize design-role replacements for the same person. Mixed-runtime tests verify retained roles, immediate loss and return of access, optimistic versions, elevated-role confirmation, and transactional audit and outbox writes.

The Rust API creates departments, products and applications, updates department ownership and hierarchy, and advances application lifecycle state. The write tests race both servers, replay creates in either direction, check linked assets, and verify audit and outbox counts.

Repository registration, application interfaces, data assets and interface source updates also run in Rust. Tests cover the deployment’s local-repository root, declaration provenance, idempotent retries, asset relations and source-path validation.

Rust also declares dependencies, records their declaration evidence and links consumers to the interface. A consumer that pins a deprecated version receives a migration task in its own project. The transaction rolls back on duplicate edges, and retries work across runtimes.

Company secret metadata, creation, replacement and revocation run in Rust. Existing workers can decrypt records written through the native API. Both APIs serialize concurrent replacements using the stored row version. Revocation clears the encrypted value and wrapped key, and audit events contain metadata only.

The native API reads and writes repository merge mode, contract evidence policy and required CI checks. Approval pages can read who may complete a merge and which checks passed at the approved head. Mode changes take the same PostgreSQL locks as the merge executor and revoke obsolete open approvals in the same transaction. Cross-server tests cover policies read by the existing executor, person- and worker-created approvals, reruns, partial provider reads, revoked approvals, tenant isolation, response bytes and ETags.

The Rust API also reads and updates repository test profiles. A repository with no stored profile uses the platform’s default runner and accepts an initial update at version zero. Both APIs and the worker use the same checked-in runner specifications. Hosted and private worker reports now classify Node TAP and Python unittest output in Rust, including ordinary passes, skipped tests, expected failures, dependency errors and timeouts.

The Rust API serves all ten worker-pool routes. Operators can create, inspect, list and revoke pools. A newly created pool returns its credential once, including when the client later retries through the other API. Private workers can send heartbeats, lease and renew jobs, report completion or failure, and record a stop after losing a lease. Tests run the existing private worker against the Rust API and cover expired deadlines, mixed worker versions, queued jobs, duplicate reports and revoked credentials.

The native run inspector serves event pages, outcome evidence and private-worker lease timelines. Event links use positions in each run's own history, including when sequence numbers have gaps. The lease view distinguishes a worker-reported stop from the platform's lease and records verified publication evidence from the run. Tests compare JSON bodies and ETags across implementations and check tenant isolation on the native endpoints.

Rust identifies earlier task attempts whose final files can be reused and the pull request pinned for a rework run. It verifies the stored bytes, digests, deletions, pinned base and publication history before returning the manifest. Three integration suites compared these reads with the existing API, including ETags, tenant restrictions and a paginated attempt history (37 tests).

Owners can review the recorded outcome check and close a cancelled run whose outcome is unknown. The Rust API checks the observed revision under the same lock as run effects, preserves unresolved spend and writes the decision with its audit record. Both implementations use database timestamp precision and run ID to identify the latest run before changing its task. Four integration suites exercised these paths with a real worker and workflow service (39 tests).

The API scheduler runs `aicos-api reconcile-dispatches` to recover committed runs after an interruption. The Rust command leases due records, signs the worker envelope, starts the recorded workflow on its original queue and settles the dispatch and any linked run authorization together. A workflow that was already started counts as delivered. An ambiguous start stays pending. Integration tests read the signed envelope from Temporal history and exercise recovery on both the legacy and spend-ledger queues. The application database connection requires standard PostgreSQL TLS negotiation.

Rust accepts run cancellation and records the first actor, timestamp, pool-job cancellation and pending delivery in one transaction. It then contacts the run's recorded Temporal workflow. The Rust scheduler and the `aicos-api reconcile-cancellations` command recover overdue deliveries using the same implementation. The command uses the tenant service principal and the database claim token. A missing Temporal namespace or an unreachable service leaves the cancellation pending for retry.

Run inspectors can compare the pinned brief with the current task and see cited reviewer feedback on the original and subsequent run. The comparison distinguishes superseded, removed, added and edited requirements.

The native task evidence and pull request views retain the CI observation fingerprint used by reviewers when accepting work. Tests compare HTTP cache validators, paged CI results and the handling of changes between display and acceptance.

The file inspector lists recorded writes, edits and deletions and compares two versions using the run's own artifacts. It checks the stored bytes against their recorded digest before showing content or attaching a test or publication. The hosted worker, private worker and inspector share Rust workspace hashing. Rust also computes the bounded line diff. Cross-runtime tests compare JSON and ETags for files with missing, altered, binary and oversized content. The artifact download endpoint preserves raw bytes, cache headers and download filenames and restricts CSV exports to owners and admins.

The API and workers sign and verify work envelopes using the same Rust implementation. Existing signed envelopes remain valid until their original expiration. The private worker polling loop, model calls and Temporal activities still run in TypeScript.

Outbound calls for REST connections, MCP, webhooks and push delivery use Rust for DNS resolution, address policy, verified TLS and HTTP. Each request connects only to the addresses checked for that request, with a bounded response and a deadline. Encoded responses and duplicate headers retain their previous representation. The read-only PostgreSQL connector also uses the Rust address policy. The transport was checked against the previous implementation across 4,105 addresses, 18 request/response pairs and a local TLS fixture.

Scoped REST calls validate the method and allowed path in Rust, send credentials through the guarded transport and hash the returned bytes before decoding text. The same client probes the base endpoint during connection verification. Signed events use Rust HMAC-SHA256 in both the outbox sender and the incident receiver. The migration checks compared 4,272 scope decisions, 495 signature checks and 15 HTTP responses with the previous implementations.

The MCP client now initializes sessions, handles JSON or SSE responses, lists tools across pages and invokes tools in Rust. The worker and connection verifier use this client through the native binding. It preserves the session header, per-request IDs, discovery limits, raw tool results and error categories. Compatibility checks compared 1,224 parser cases and 14 HTTP sessions, including pagination, both transports and refused credentials.

The read-only PostgreSQL connector opens connections and runs queries in Rust. It connects to the approved address, verifies the original hostname for TLS and supports both PostgreSQL TLS negotiation modes. It verifies the connected role's privileges, starts a read-only transaction and enforces statement, row and byte limits. It preserves numeric precision in nested JSON and quotes CSV output, including spreadsheet formula characters. Application integration tests cover the disposable read-only database and approved exports. Local wire tests exercised both TLS modes with a trusted certificate, an unknown issuer and a mismatched hostname.

The standalone API runs read-only connection queries. Rust resolves the tenant's environment or company vault credential, enforces network and database limits, and writes the query digest, row count and truncation flag to the audit log. A cross-server test compares response bytes, ETags and audit metadata for nested JSON, numeric field names, nulls and high-precision numbers. Another test reads through an encrypted credential written by NestJS and verifies that revocation blocks the next query. The public trust bundle in `crates/outbound/trust/node-bundled.pem` comes from the pinned Node runtime's `tls.getCACertificates('bundled')`. Refresh it when updating that runtime.

The native API registers and lists GitHub, HTTP, MCP and PostgreSQL connections. Admins can revoke a connection or mark discovered MCP tools read-only. Connection registration applies the provider defaults, tenant secret namespace, vault ownership and private-network permissions. Tests cover retries between the two APIs, competing registrations of the same alias, version preconditions, visibility and the MCP tools subsequently available to the worker.

Connection verification also runs through the native API. It resolves the current credential, probes HTTP, discovers MCP tools, verifies PostgreSQL role privileges or requests the GitHub account identity. Verification rechecks revocation before committing its result. The integration suite revokes a connection in NestJS while Rust waits for its remote server, then checks that the stored connection stays revoked. Rust tests exercise GitHub identity headers, same-origin and cross-origin redirects and refused and unavailable providers with local HTTP servers. A malformed, nonempty GitHub JSON response uses a generic diagnostic in Rust.

The native API implements all five event subscription routes. An owner or admin can create or revoke a subscription and start a new delivery round for a dead-lettered event. Authorized members can read subscriptions and delivery history. Both servers share idempotency keys, transaction locks, audit events and the outbox. Tests exercise a real failed webhook through eight attempts, then request redelivery in Rust and replay it in NestJS. Company-scoped vault references are validated before registration.

The Rust API serves seven notification routes for subscribing, naming, pausing, resuming and revoking browsers, listing devices and paging delivery history. Both servers serialize device registrations for the same person and tenant so two concurrent requests cannot exceed the 20-device limit. Browser opt-in uses the configured VAPID public key. The sender uses Rust to sign VAPID tokens and encrypt RFC 8291 payloads. The six integration suites exercise real identity tokens, database isolation, retries and decryption by an independent receiver. The Rust sender rechecks the current action before dispatch and records the outcome of each attempt.

Hosted and private workers serialize Ollama and OpenAI-compatible model requests in Rust. The body used for the spend reservation is the one sent to the provider, including nested tool arguments and output limits. Rust computes the input bound, remaining output allowance, and micro-dollar reservation with arbitrary-precision integer arithmetic for the charge. Direct model calls and stored completion receipt lookups use a cancellable Rust HTTP client with the embedding process's TLS trust anchors. Credentialed requests return redirects to the caller. Deployments explicitly using Node's environment proxy still use its transport. Rust decodes both providers’ replies, including call IDs, argument validation, completion reasons, reported usage and provider response IDs. Rust also validates stored receipts against the expected response ID, model and token counts used in spend reconciliation. Rust ranks observed routes using review acceptance, success, latency and cost, and enforces the configured fallback order and allowed routes. The worker bridge measures elapsed time with its existing clock. The main agent-run workflow still schedules activities in TypeScript.

The project timeline combines six kinds of events in Rust and accepts cursors issued by either server. Reviewer lookup reports eligible members and whether the caller may reassign a task after a membership change.

The Rust API creates and lists company design systems, publishes immutable versions, and reads and updates project adoptions. Design version digests and idempotency hashes use the existing JavaScript key order and number formatting. Version publication and stored-token rendering use the same Rust CSS grammar.

The Rust API creates and lists design briefs, loads their concepts, reviews, renders and linked pull requests, and records concept decisions. Both API implementations lock the brief before accepting a decision so concurrent approvals against the same revision produce one approval.

The Rust API also accepts and renders design concepts, then compares an implemented page against the approved concept at the pull request head. Concurrent renderers share the completed screenshots and audit record. The review records failed comparisons, material visual differences and new blocking accessibility findings. Idempotent retries can cross the two servers. Source checkouts resolve Chromium's Playwright driver and axe-core from `apps/api/node_modules`. Installed services can set `AICOS_RENDER_NODE`, `AICOS_PLAYWRIGHT_DRIVER` and `AICOS_AXE_SOURCE` to the corresponding executable and package files.

The Rust API serves implementation review details and records approval or rejection of material deviations. It checks the review revision, the requester’s identity and the reviewer’s design authority before recording a decision.

The API renders design prototypes through Rust at both review viewports. Rust drives the pinned Playwright package over a private pipe, serves the document offline with its content security policy, applies design tokens and runs axe-core. The driver still requires Node and Chromium. Comparisons against the prior renderer produced identical PNG bytes, computed CSS and accessibility findings, including after a browser restart and during queued renders.

Design implementation reviews decode and compare the approved and submitted Chromium screenshots in Rust. The decoder validates chunk checksums, dimensions and decompression limits; the review retains its existing channel tolerance and viewport scoring.

Rust serves build and deployment details and lists, including the latest CI history and sync results. Both servers break ties on creation time by descending ID when listing builds or deployments. Rust handles access-grant requests, decisions, revocation and lookup. A row lock serializes competing reviewers; signed tokens draw scopes from active grants. Rust issues, lists and revokes application credentials, exchanges them for five-minute ES256 interface and build tokens, and publishes the matching verification key set. Both servers accept the same signed build tokens and application-scoped idempotency keys. Rust records builds and their artifact relationships and handles deployment outcome reports and abandonment. The live-release and portfolio views include post-release corrections and evidence withdrawals. Checks with identical observation and recording times use their ID to select a consistent result.

Rust serves the latest pull request impact check, current contract evidence and the exact evidence bound to a merge approval. It detects changes to the head, published baseline, pinned versions and consumers. Owners and admins can record an audited exception for a fresh non-clean check. Three suites compared legacy and per-version results and verified exceptions against the existing merge approval flow (23 tests).

Rust serves interface deprecation, retirement, consumer progress and migration-plan approval. Retirement checks the remaining consumers under lock and requires an approval bound to the exact set when consumers remain. Four integration suites (41 tests) exercised migration completion, evidence, replacement versions, concurrent requests and downstream work queues.

The Rust API identifies groups of similar capability requests across provider applications and records proposals to consolidate them. Creating a proposal binds the approval to the provider project, requests and rationale in the same transaction. The portfolio integration suite compared both servers’ candidate groups and proposals, retried creation across servers and executed the resulting approval with the existing approval engine (18 tests).

Rust also serves capability request detail and company lists, provider scheduling and provider queues. The detail includes similar open requests, decisions and blocked work. Queues count consumers across consolidated requests, and cancelled primaries release their followers. Four suites passed 49 tests, including cross-server comparisons of lists, details and queues and schedules persisted through Rust.

Rust serves provider question detail, handoff and owner recovery. Both servers normalize assignment UUIDs before checking whether the recipient made a provider decision. Four suites passed 30 tests, including membership and role changes, handoff races, caller-specific views and queue and notification effects.

Capability request submission, escalation and consumer verification run in Rust. Submission validates the project, provider versions and blocked tasks and shares its idempotency key with NestJS. Verification records the evidence and every resulting state transition atomically. Five integration suites passed 57 tests covering blocked tasks, consumer/provider separation, consolidation, verification failures and retries.

The native consolidation route locks both requests in ID order, checks their provider and environment, links the consumer work to the shared provider task and records each intermediate decision. Three suites passed 41 tests, including a Rust consolidation followed by provider delivery through NestJS and verification through Rust.

Rust handles triage, clarification, acceptance, rejection, alternatives, rework and cancellation of capability requests. Acceptance creates the provider task, and eligible followers advance together or regain independent scheduling after rejection or cancellation. Five suites passed 59 tests, including handoff separation, disallowed transitions, shared work and consumer verification.

Rust creates and edits deployment requests, resolves exact artifact and rollback targets, and binds a production request to the deciding staging verification under the shared database lock.

Rust serves the application release policy used by deployment approvals. Concurrent changes to the same policy version admit a single writer, with the policy, audit entry and outbox event committed together.

The requirement picker, review-question search, signal finder and file search run in Rust. File search links each result to its recorded run event and distinguishes a deleted path from a recreated one. Both APIs accept the same signed cursors and return matching cache validators. Search excerpts share a native implementation that keeps complete Unicode characters at window boundaries.

The Rust API also serves the project dashboard and the review-question discussion. Reviewers can ask, withdraw, redirect and mark an answer seen. Teammates can answer or return a question. Tests race these actions with task transitions and compare the discussion and work queue after each decision. Cancelling an unused run authorization in Rust races against dependency clearance in the platform worker without starting duplicate work.

Rust records, reads, searches, supersedes and invalidates company knowledge. Corrections take the row lock before recording their time, so acceptance and correction order agree. Both APIs now keep complete Unicode characters at the search excerpt boundary. Cross-server tests compare ranked results, version tags, visibility, idempotent retries and racing corrections.

Rust reads retrieval receipts, corrections, accepted-work reviews and follow-up task origins under the reader’s current access to the whole knowledge lineage. A concurrent review commits one decision and at most one follow-up task across the two APIs. The ingestion failure list and summary rebuild use the acceptance, receipt and evidence as recorded at the time. Both API processes now use the Rust summary renderer to fit the UTF-8 budget and preserve citations.

Rust also serves asset lineage declarations and graph traversal. The integration suites compare cyclic graphs, staging and production dependencies, and cross-server replay of a declaration. Both servers reject self-links even when a client changes the UUID letter case. Knowledge receipt and accepted-work cursors accept the full documented 20-digit timestamp without overflowing a database integer.

Rust creates, edits and lists tasks, including the active, finished and coordinator views. A cursor from either implementation works on the other. Task and run detail responses include historical run settings, effective dependencies, review eligibility and frozen acceptance evidence. Side-by-side tests compare responses and task version tags for work created before and after a reviewer decision.

The Rust API reads and changes task coordinators. Each handoff checks the coordination revision, locks the open task and records its history, audit and outbox event together. Both servers return the same history, candidate list and revision ETag.

The Rust API creates, updates, replaces and drops project requirements, maintains their links, and lists their status and acceptance citations. Link search covers tasks, design briefs, pull requests, interface versions and evidence, with project and company scoping and cross-server pagination. A successor, the change to its predecessor, the decision record and both audit events commit together. A client can retry a replacement on the other server with the same idempotency key.

Catalog search in Rust and the existing worker use the same parameterized SQL under the caller’s database role. The tests cover registered operations, literal wildcard searches and cross-tenant isolation.

The native catalog serves department, product and application lists, product details, application dependency graphs, interface histories, and published contracts with their evidence IDs. Its cross-runtime tests use a populated portfolio, verify project-scoped pagination, and compare conditional GETs using identical headers.

The Rust API recovers stranded plan drafts in process. The standalone `aicos-reconcile-plans` command runs the same pass with the API's runtime database role and Temporal settings. Its JSON output counts claimed, failed, skipped and inconclusive drafts. Each failure writes its audit and outbox event under the original claim. A missing namespace leaves the draft eligible for a retry after its lease expires.

The Rust API creates and lists blueprints, captures numbered versions and serves verified version content. Captures preserve the department and agent hierarchy, omit company-bound tools and tracker-imported task text, and reproduce the original content digest. The live tests compare JSON bytes and ETags across both servers. The native server also previews and applies blueprints. It binds confirmation to the target company, version and policy choices, then writes the accepted changes, audit and outbox in one transaction. Existing policies, concurrent changes and newly occupied slugs are checked before installation finishes.

The Rust API configures reconciliation schedules, lists past runs, filters drift findings and records human resolutions. Both servers serialize the first schedule write for a company. Two concurrent requests using version zero produce a single created schedule and one stale-version response.

## Temporal workflow compatibility

The hosted Rust worker executes `agentRun`, `planDraft` and `baselineCheck`. Planning and baseline activities use signed run identities, worker-role PostgreSQL transactions and the original Temporal activity names, retry policies and deadlines. A native workflow can replay the success and failure histories recorded before its migration. Run the offline replay from the repository root.

```sh
cargo run --locked --bin aicos-workflow-replay -- tests/fixtures/histories/*-typescript-*.json
```

The live compatibility fixture uses a disposable queue to inspect activity scheduling and preserve original failure messages. Separate live tests run the real Rust planning and baseline activities against PostgreSQL, Temporal, HTTP model endpoints and a TLS GitHub stand-in. They cover private-pool capability checks, lease loss, unknown spend, cancellation, late completion, conditional writes and recovery. Production workers poll the configured workflow queues and their derived activity queues. When setting `TEMPORAL_PLANNING_TASK_QUEUE`, use the same dedicated name on the API and hosted worker and start the worker before enabling dispatch.

## Run the native services locally

Use the local setup guide to prepare PostgreSQL, Keycloak, Temporal and the project environment. The full development command starts the Next.js frontend, Rust API and hosted Rust worker.

```sh
pnpm infra:up
set -a
. ./.env
set +a
pnpm db:migrate
pnpm dev
```

For a production-style package launch, install workspace dependencies and build the release binaries from the repository root. Run the two start commands in separate terminals.

```sh
pnpm --filter @aicos/api build
pnpm --filter @aicos/worker build
pnpm --filter @aicos/api start
pnpm --filter @aicos/worker start
```

Both package launchers load the repository `.env` when present and replace themselves with native executables. The worker starts `aicos-workflow-worker --hosted`. It reads `WORKER_DATABASE_URL` for the restricted worker role, `WORKER_ENVELOPE_KEY` for signed work, and the Temporal address, namespace, queues and TLS settings. Production also requires `RELAY_DATABASE_URL` for the outbox relay. Set `CREDENTIAL_BROKER_URL` to the API's base URL so scoped REST reads go through the credential broker (ADR-0207); unset, the worker resolves those credentials itself. Its loopback health endpoint is `/health/live` on `WORKER_HEALTH_PORT`, default 4002. Deployed private pools run the `aicos-private-worker` binary included in the private-worker image.

The Rust API reads `DATABASE_URL` for the application role. The renderer starts the Playwright Chromium driver through Node and loads axe-core into the browser to collect accessibility evidence. Keep the API package's pinned renderer dependencies and Chromium browser installation available. OpenAPI contract validation runs inside the Rust process. API jobs start by default. Set `AICOS_BACKGROUND_JOBS=false` only on isolated test processes when a suite triggers passes explicitly.

Run local verification from the repository root.

```sh
cargo test --locked --workspace
cargo clippy --locked --workspace --all-targets -- -D warnings
pnpm --filter './packages/*' build
pnpm test:unit
```

To verify the committed tree on Linux without sharing database fixtures, run the following command. Docker Compose starts a private PostgreSQL, Keycloak and Temporal stack with no published ports. The verification containers use the same captured commit for their native and JavaScript builds. The script removes its containers and volumes when it exits. The verification containers default to three CPUs (override with `AICOS_VERIFY_CPUS`). The browser production build compiles workspace packages sequentially to leave memory for the database and identity services.

```sh
scripts/verify-linux.sh --platform linux/arm64 --isolated-stack --suites unit,db,e2e
```

Rust refreshes in-progress GitHub deployments from provider status history. Six release suites passed 63 tests, including a manual refresh racing the background reconciler and checks on who may report an outcome.

Rust imports GitHub Dependabot alerts into repository-scoped incident signals. All 48 incident tests passed, covering partial reads, refusal to follow another host, upstream closure, recurrence, permissions and remediation task creation.

Rust inspects a terminal run’s publication against GitHub, reconstructs its expected Git tree from the pinned base and verified artifacts, and records a dated observation. Attaching a verified pull request to its task compares the provider again and rechecks the local target under the task lock. The publication suites exercise provider timeouts, changed heads and bases, concurrent attachment and a pull request recorded during comparison.

Rust serves the company change feed and marks individual entries reviewed. Review tokens remain bound to their reader, project filter and period. Eight suites passed 47 tests, including continuing an existing cursor and replaying a Rust-issued token through NestJS. Four publication suites passed all 44 tests after the attachment migration.

Rust ranks company blockers by the number of distinct downstream tasks. The blocker and runnable-work suites passed 16 tests, including direct and transitive dependencies, scope limits, and a capability request that owns a dependency.

Rust accepts approval requests for all eight gated actions. It binds the requested effect, checks cited evidence, and records the request and its replay key in one transaction. Nine suites passed 170 tests, including a Rust-created request replayed through NestJS for a REST write, an MCP tool call and a PostgreSQL export.

## Remaining work

| Work                                                                       | Acceptance                                                                                                                                                                               |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Support direct TLS negotiation for the application's PostgreSQL connection | Verify an end-to-end TLS connection with strict certificate and hostname checking on a server configured for direct negotiation. Standard PostgreSQL TLS negotiation is available today. |
| Port the private worker poller, hosted workflow and execution activities   | Run real leases, cancellation, restart, provider calls and recovery. Replay pre-migration Temporal histories before switching existing queues.                                           |
| Retire TypeScript worker launchers and cross-runtime adapters              | Start the full application from a clean checkout and verify upgrades with active work.                                                                                                   |
| Certify the complete backend migration                                     | Repeat the full PostgreSQL, Keycloak, Temporal, Docker, browser and recovery suite ten times on the final build. The HTTP cutover has its own browser and contract results.              |

Rust executes the eight gated approval actions and promotes deployments. Eleven suites passed 203 tests, including a lost GitHub response, stale evidence and older agent requests without a correlation ID.

Tenant search runs on the Rust listener across 17 result kinds. Thirteen suites passed 124 tests covering permissions, exact identifiers, project filtering, ranking and pagination. The search suite also passes signed page cursors between the two implementations in both directions.

Rust finds runnable task and employee pairs for a project, ranks runnable blockers for a company, and reads and updates the project’s Next task. The bounded scan rechecks employees whose pools were offline on an earlier page. Five suites passed 38 tests covering choice races, cancellation, read-only discovery and repository-free tasks.

The project coding checklist and organization Home’s first-deliverable view use the Rust task scan, acceptance receipts and file-continuation checks. Eighteen integration suites passed 107 tests covering onboarding, repository selection, failed-run recovery, cancellation and acceptance.
