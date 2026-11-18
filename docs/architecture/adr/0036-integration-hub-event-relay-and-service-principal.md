# ADR-0036: Integration Hub kinds, outbox relay with signed event subscriptions, MCP/REST tool gateway, read-only database connector, and the per-tenant service principal

- **Status:** Accepted
- **Date:** 2026-11-17
- **Owner:** platform
- **Requirements:** PRD INT-001 (connections, secret references, grants, lifecycle), INT-005 (MCP
  tool gateway, scoped REST integrations, event subscriptions), INT-007 (read-only/approved
  database connectors, safe data export), INT-012 (outbox/inbox, idempotent processing), SEC-003,
  SEC-008, NFR-002, NFR-010; builds on ADR-0023, ADR-0024, ADR-0025, ADR-0028, ADR-0033, ADR-0034,
  ADR-0035

## Context

The M4 Integration Hub knew one kind of connection (GitHub). Every mutation already wrote an
outbox event in its transaction (SAD §6.4), but nothing delivered them. Agents could only use
built-in tools. Background work (delivering events, later reconciliation and automatic
ingestion) has no person behind it, yet every tenant table is protected by RLS policies that
require an active member in context, and audit rows must name a real actor.

## Decision

### 1. Service principal (per tenant)

- `users.kind` is `human` or `service`. A service user has **no OIDC issuer/subject** (CHECK:
  human ⇔ OIDC identity; service ⇔ `service_tenant_id`), so `auth.upsert_oidc_user` can never map
  a token to it: it cannot authenticate by OIDC or bearer token.
- One per tenant, created on demand by `auth.service_principal(tenant)`, a flag-gated definer
  (ADR-0025, flag `service-principal`) that inserts the user and an **active membership with
  role `service`** (the role enum is extended; invitations cannot grant it). The RLS helpers
  therefore treat it as an active member of exactly that tenant.
- `withServiceTx(db, tenantId, fn)` (packages/database) is the only way to act as it: it sets
  `app.user_id` to the principal and `app.tenant_id`, transaction-local.
- The authz matrix gives `service` only `events.relay`, `integration.reconcile`,
  `knowledge.ingest`; no person's role includes these (`SERVICE_ACTIONS`). `TenantGuard` maps a
  `service` membership to 404 (`isRole` admits people's roles only), and the member directory and
  `assertActiveMember` exclude it (it is never a manager, owner or reviewer).
- Audit: the runtime audit policy now requires `actor_type = auth.current_user_kind()`, so a
  person audits only as `human` and the principal only as `service`.

### 2. Connections (INT-001)

- `provider ∈ github | http | mcp | postgres`; `alias` (`^[a-z][a-z0-9-]{1,30}$`, unique per
  company, required except GitHub) names the connection in tool ids; kind-specific `config` is
  validated by a strict Zod schema per provider (`ConnectionCreate.superRefine`):
  `http {baseUrl, allowedPaths[]}`, `mcp {endpointUrl}`, `postgres {}` (the connection string is
  the credential reference), `github {}`.
- Lifecycle `pending → active | failed`, `POST /v1/connections/:id/revoke` (If-Match; terminal).
  Kind, alias, config and `allow_private_network` are immutable (a trigger): changing what a
  granted tool reaches would silently widen the grant — create a new connection instead.
- Verify talks to the live service and records `failed` with the reason on any error, timeout
  included (NFR-010): http probes the base URL, mcp runs `initialize` + `tools/list` and stores
  the discovered tools, postgres reports `current_user@database`.

### 3. Outbound network guard (SSRF)

`packages/integrations/src/net.ts` performs every outbound integration call: the host is
resolved and **every** address classified (loopback, private/link-local/CGNAT/multicast/
documentation/IPv4-mapped, public); the check runs inside the socket's own DNS lookup, so the
connection goes to the checked address (no rebinding window). Redirects are never followed (a
3xx is returned as is), responses are capped at 256 KB (truncate or error per caller), calls
time out after 10 s. Plain http is accepted only when every resolved address is an admitted
non-public one, decided on the same resolution the socket connects with. Non-public includes
IPv4-compatible `::/96`, NAT64 `64:ff9b::/96` and `64:ff9b:1::/48`, site-local `fec0::/10`.
Refusals name the address class, never the resolved address.

- Connections reach loopback/private addresses only when an **owner** set
  `allowPrivateNetwork` at creation **and** the deployment flag
  `ALLOW_LOOPBACK_INTEGRATION_TARGETS` is on.
- Event subscription targets: https to public addresses; loopback only with the flag; never
  private ranges.
- `ALLOW_LOOPBACK_INTEGRATION_TARGETS` follows ADR-0035's stricter default: on only when the raw
  `NODE_ENV` is `development` or `test`, off when unset or `production`.

### 4. Scoped REST tool and MCP tool gateway (INT-005)

- Agent tool ids: `http:<alias>` and `mcp:<alias>:<tool>`. They may be granted (agent
  `allowedTools`, company execution policy) only while the connection is active and, for MCP,
  only for tools discovered on verify. At run start the effective tools are the intersection of
  grants, policy and what the company's active connections offer. Model-facing names replace
  `:` by `__` (OpenAI-compatible function names); the worker maps them back against the run's
  grants only.
- `http:<alias>`: method, path, query, body. The path may contain only RFC 3986 path
  characters **except `;`**. That rules out `\`, whitespace and control characters, which WHATWG
  URL parsing rewrites or strips. It also rules out `;`, because Servlet containers (Tomcat, Jetty,
  Spring) strip `;params` from a segment, so `..;` would act as `..`.
  `%` is accepted only as a well-formed `%XX` escape (no `%u`, no truncated escapes). These
  escapes are refused: encoded `.` `/` `\` `;` (`%2e %2f %5c %3b`), `%25`, control characters
  (`%00`–`%1f`, `%7f`) and every byte ≥ 0x80 (overlong UTF-8 such as `%c0%ae`, encoded fullwidth
  dots). Dot segments are refused.
  The path is matched against the allowed globs, then the URL is built. The path the parser
  produced must equal the checked path and match the globs again (fix rounds 1–2: `x\..\admin`,
  `.\t.` and `..;` bypasses). Refused paths are echoed in errors with control characters
  replaced, at most 200 characters. The same check applies to agent calls and to `http.write` requests by people. **GET is `read`** and runs in the worker.
  Any other method is `high`: the worker records an approval request **`http.write`** whose
  target is the exact request (method, path, query, body, resolved URL); the API executor
  performs exactly that request after approval and records the response status and digest as
  evidence.
- `mcp:<alias>:<tool>`: streamable-HTTP JSON-RPC 2.0 (`initialize`, `notifications/initialized`,
  `tools/list` with cursors, `tools/call`; JSON or SSE answers), implemented without a new
  dependency. Risk is **`high` unless an admin marked the tool read-only**
  (`PUT /v1/connections/:id/tool-policy`, If-Match); high calls record an approval request
  **`mcp.call`** (exact tool and arguments) executed by the API after approval.
- Every result the model sees is wrapped with `untrusted()`; tool output never widens grants.

### 5. Read-only database connector and approved export (INT-007)

- `postgres` connections resolve their credential reference to a connection string in the
  process that needs it. Each query runs in `BEGIN TRANSACTION READ ONLY` with
  `statement_timeout = 5s`, a 1000-row cap (`LIMIT 1001` around the statement) and a byte cap
  (1 MB for query answers, 5 MB for exports): the database serializes each row as JSON with a
  running size total and sends NULL instead of any row past the bound, so an oversized result is
  refused without being held by the API. Result columns must have distinct names. A conservative
  allow-list (first keyword SELECT/WITH, no semicolons) is a usability guard; **the read-only
  transaction is the real protection**. Verify refuses superuser and BYPASSRLS roles, members of
  `pg_read_server_files`, `pg_write_server_files` and `pg_execute_server_program`, and roles
  with INSERT/UPDATE/DELETE/TRUNCATE on any table or view, or CREATE on a schema or the database
  (sequence USAGE is tolerated; `nextval` fails in the READ ONLY transaction). TLS is required
  and verified (`sslmode=require` is treated as verify-full); `sslmode=disable` is accepted only
  for a loopback database.
- `POST /v1/connections/:id/query` (`integration.query`: owners/admins) returns rows; the read
  is audited with the query digest and row count, never the data.
- `POST /v1/connections/:id/exports {query, reason}` (`approval.request`) raises a
  **`data.export`** approval request whose target binds the connection, alias, query and its
  digest. On execution the CSV (formula-neutralized) is written to `artifacts`
  (`kind = data_export`, `text/csv`, sha256) with approval evidence pointing at it. Export files
  are served to owners and admins only.

### 6. Outbox relay and event subscriptions (INT-012)

- `event_subscriptions`: company, event types, target URL, tenant-namespaced `secret_ref`
  (ADR-0028), status `active | revoked` (terminal; target/secret/events immutable).
- `outbox_events.company_id` is **derived by a trigger** from the aggregate row as the inserting
  role sees it (never trusted from the inserter); tenant-level events have none and reach no
  subscription.
- The relay runs **in the platform worker process** (loop; enabled by `RELAY_DATABASE_URL`, an
  `app_runtime` connection). `auth.claim_outbox_events(limit ≤ 50, lease)` is the only
  cross-tenant read: a flag-gated definer that leases due events with `FOR UPDATE SKIP LOCKED`
  and a claim token, returning only ids per tenant. Each event is then processed inside
  `withServiceTx` for its tenant, re-locked `FOR UPDATE` with its claim token, under RLS (only
  the service principal may read or advance the outbox and insert delivery attempts).
- Delivery: HTTPS POST of `{id, type, tenantId, companyId, occurredAt, aggregate, data}` with
  `X-AICOS-Event-Id`, `X-AICOS-Event-Type`, `X-AICOS-Timestamp`, `X-AICOS-Delivery-Attempt` and
  `X-AICOS-Signature: sha256=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>`
  (`verifyEventSignature` is the receiver side). 2xx is success. Failures retry with
  exponential backoff (5 s doubling, capped at 1 h) up to **8 attempts**; the 8th failure is
  `dead_lettered` and audited as the service. Every attempt is an immutable `event_deliveries`
  row, unique per (event, subscription, attempt), so racing relays cannot record a duplicate.
  `published_at` is set when every matching subscription has succeeded or been dead-lettered.
- Only subscriptions that existed when the event was written receive it. The relay's own
  bookkeeping is audited but not re-published (no events about event delivery).
- Delivery is at-least-once (a lost acknowledgement can be retried); receivers deduplicate on
  `X-AICOS-Event-Id`.

### 7. No inbound inbox for cross-application events

A generic inbound `POST /webhooks/aicos/:subscriptionId` for other tenants' applications is
**not built**. The supported inbound events today are provider webhooks (GitHub), which already
use the deduplicating `webhook_deliveries` inbox (unique delivery id per connection, written by a
narrow definer, ADR-0025). Cross-application events between AI Company OS tenants have no
supported producer/consumer contract yet; accepting them would add an unauthenticated write path
into tenant data without a use case. When one appears it will reuse the same pattern: a
per-source secret, signature verification on the raw body, and a unique (source, event id) row.

## Consequences

- Operators must provide tenant secrets (`env:T_<tenant>_…`) to the API (verify, execute) and to
  the worker (run-time reads, relay signing).
- With `RELAY_DATABASE_URL` unset no events are delivered and the outbox grows; this is visible
  as unpublished rows and per-subscription delivery counts.
- **Service principal breadth.** At the database level the principal is an active member, so
  under RLS it can read, and write wherever members can, every row of its own tenant. The
  boundary is code: only `withServiceTx` callers act as it, and they check
  `can('service', …)`. Like every principal, its context is a transaction-local `set_config` on
  an `app_runtime` connection. Any code holding an `app_runtime` connection can set `app.user_id`
  to any user id, the principal included. RLS guards against a wrong tenant or user from a
  verified caller; it does not guard against compromised API/worker code. Task 9 reuses the
  principal for reconciliation and automatic ingestion.
- **Relay limits.** Events are processed one at a time in claim order, across tenants, by
  however many relay loops run. A tenant with many slow or failing subscriptions (10 s timeout
  each) delays everyone's delivery: this is a noisy neighbour. The relay keeps the event row locked
  (one transaction, one pooled connection) while it POSTs to the subscriptions. Upgrade path:
  per-subscription delivery rows claimed independently (the lock is held only to record),
  per-tenant fairness (round-robin over tenants in the claim) and concurrency limits per tenant
  and target, then a queue (Temporal activities) if volume requires it.
- **Company derivation and backlog.** The event's company comes from the aggregate type mapped
  to a table name (`x` → `xs`, `y` → `ies`, `company` → itself). Aggregates whose table does not
  follow the convention, or that are tenant-level, get no company and reach no subscription.
  An aggregate that needs delivery must follow the convention or get an explicit mapping. On first
  start the relay publishes the existing backlog of unpublished events without delivering it:
  only subscriptions older than an event receive it.
- **Export vs query.** A member may _request_ an export (`approval.request`), because nothing
  leaves before an approver of the policy's role (default admin) approves the exact query digest.
  A direct query (`integration.query`) returns data immediately, so it is owner/admin only.
  Export files are served to owners and admins only.
- **Database connector limits.** Verification is a one-time check at verify time: grants made
  later are not seen, so the READ ONLY transaction is the real guard. The write check uses
  `has_table_privilege`, which misses column-level INSERT/UPDATE grants. A query that calls
  `dblink` (or any extension opening its own session) runs that session outside the READ ONLY
  transaction. Use a dedicated role with SELECT only and without such extensions.
- **Relay required in production.** The worker refuses to start without `RELAY_DATABASE_URL`
  when `NODE_ENV` is production or unset. Elsewhere it logs a warning.
- Approved `http.write` / `mcp.call` / `data.export` executions run inside the approval's locked
  transaction (as `pull_request.merge` does, ADR-0033), bounded by the 10 s / 5 s timeouts.
- Not done here: agent-facing database tool (queries are API-only), retry/replay of
  dead-lettered deliveries from the UI, per-subscription secret rotation.
