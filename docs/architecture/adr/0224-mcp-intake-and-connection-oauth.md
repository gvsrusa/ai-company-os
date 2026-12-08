# ADR-0224: MCP intake review and connection-bound OAuth

- **Status:** Accepted
- **Date:** 2026-12-07
- **Source:** Cowork slice 07c "Review MCP intake and bind OAuth to one connection"
  (`docs/design/cowork/BATCH3.md` §07c, `docs/design/cowork/DECISIONS.md` §2–3), decided under
  the founder's delegation. Builds next to slice 07b (MCP grants) without changing it.

## Context

Founders already have MCP servers defined for CLI agents (`mcpServers` JSON in Claude Code,
Cursor, VS Code). They want to bring those definitions in without retyping them, but a pasted or
detected definition can carry commands, inline keys, private endpoints or unsupported transports,
and importing must never run anything or grant any employee a tool. Remote MCP servers usually
need OAuth 2.1; one authorization must bind to exactly one connection and its return must not be
replayable, cross-tenant or cross-connection.

## Decision

1. **Review before create** (migration 0205, `mcp_intake_reviews`). `POST
/v1/companies/{companyId}/mcp-intake/preview` (`integration.manage`) parses JSON as data
   (≤ 64 KiB, ≤ 50 entries; `mcpServers` or `servers`) or reads a fresh detected report. Each
   entry gets a key (`e1…`), an alias, a transport, a sanitized endpoint (origin + path) and a
   disposition: `importable`, or `skipped` with a reason (`command_entry`,
   `unsupported_transport`, `embedded_secret`, `unknown_field`, `invalid_entry`, `invalid_url`,
   `invalid_name`, `duplicate_alias`, `policy_denied`). Inline `headers`/`env`/`args`/`cwd`, URL
   userinfo, query strings and fragments are `embedded_secret` and nothing of them is stored.
   Only Streamable HTTP is importable (SSE, stdio and WebSocket are skipped). Private or loopback
   endpoints import only for owners when the deployment allows loopback integrations. The review
   stores a sha256 digest over company, source, report and candidates and expires after 30 minutes.
2. **Apply once, by the reviewer.** `POST …/mcp-intake/{reviewId}/apply` carries the digest and the
   confirmed keys. Refused when another person applies, the review was applied, expired, changed,
   or (detected source) the installation's report was replaced. It creates ordinary `mcp`
   connections (status `pending`, no credential), records `mcp_intake_connections`, audits each
   `connection.created` and `mcp_intake.applied`, and stores a receipt on the review (final by
   trigger). Importing creates no grant; tools are granted in the 07b editor.
3. **OAuth bound to one connection** (`mcp_oauth_attempts`, `mcp_oauth_grants`). `POST
/v1/connections/{id}/oauth/start` discovers the authorization server (RFC 9728 protected
   resource metadata, then RFC 8414; resource and issuer must match; S256 required), stores an
   attempt with the sha256 of a random state, PKCE verifier, issuer, endpoints, client id, redirect
   URI, resource and actor, valid 10 minutes. Redirect URIs must use an origin in
   `MCP_OAUTH_REDIRECT_ORIGINS` and the fixed path
   `/t/{tenant}/c/{company}/integrations/mcp/intake/oauth/callback`. `POST …/oauth/callback`
   refuses an unknown state, another actor, another connection, a replay or an expired attempt,
   then consumes the state before anything else; a wrong `iss` (RFC 9207) or an `error` response
   is recorded and stores nothing. The code is exchanged with the verifier and `resource`; tokens
   are sealed in the tenant vault as `MCP_OAUTH_<connection hex>` (and `_R` for refresh), the
   connection's `credential_ref` points to it and its status returns to `pending` until the
   transport test (existing `POST /v1/connections/{id}/verify`) succeeds.
4. **Revocation is local first** (`mcp_oauth_revocations`). `POST …/oauth/revoke` in one
   transaction revokes both vault secrets, marks the grant revoked and the connection `failed`
   with a re-authorize message, so the next use is refused. The token needed for provider cleanup
   is re-sealed under its own receipt binding; the provider's RFC 7009 endpoint is called after
   commit (`revoked`, `failed`, or `not_supported`), and the cleanup copy is erased once settled.
   A failed cleanup is retried by revoking again.
5. **Detected configuration** (`installation_mcp_config_reports`). Owners/admins opt an enrolled
   private worker installation in (`PUT /v1/worker-pools/{poolId}/installations/{id}/
mcp-config-intake`). The installation reports with its pool credential (`POST
/v1/worker-pools/installations/{id}/mcp-config`) through the definer function
   `auth.worker_installation_mcp_config_report`, which keeps the last five reports, rejects
   out-of-order or conflicting sequences, and stores only source, name, transport, sanitized
   endpoint and booleans for command/env/headers. Reports expire within an hour; only a fresh
   report can be previewed.
6. **Isolation.** Every new table is `ENABLE`+`FORCE` RLS with
   `auth.current_tenant_id()`, `auth.is_active_member()` and an owner/admin role check, and uses
   composite `(tenant_id, …)` foreign keys. New errors are `409` problems with stable
   `mcp_intake_*`, `mcp_config_*` and `mcp_oauth_*` codes.

## Consequences

- External OAuth providers are **not yet qualified**. The flow is tested end to end against a
  controlled loopback authorization server and MCP server (`tests/support/mcp-oauth-server.ts`);
  each real provider needs its own qualification before it is listed as supported.
- Dynamic client registration is not implemented; the person supplies a client id registered for
  this deployment.
- The worker-side producer of detected configuration is deferred to the worker lane (slice 11
  only reports binary observations); the API, storage and opt-in exist and are tested.
- Access tokens are not refreshed yet; an expired token makes the transport test fail and the
  person authorizes again.
