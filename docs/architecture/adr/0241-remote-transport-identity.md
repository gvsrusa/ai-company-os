# ADR-0241: Remote transport identity — gateway pairing and provider-scoped channel identity

- **Status:** Accepted (gateway pairing, reconnect observation, disconnect and revocation; every
  mode test recorded `refused`; live remote OpenClaw use disabled until qualified)
- **Date:** 2026-12-08
- **Source:** Cowork slice 12c "Pair and revoke an OpenClaw gateway on a private installation"
  and the Batch 5 integration decision on shared transport identity
  (`docs/design/cowork/BATCH6.md` §12c, `docs/design/cowork/DECISIONS.md` Batch 6), decided
  under the founder's delegation.
- **Related:** ADR-0045 (harness execution restriction, unchanged), ADR-0236 (custom ACP
  registration), ADR-0232 (external identity and command authority), ADR-0207 (credential
  broker), ADR-0220 (installation identity)

## Context

Founders run OpenClaw gateways on their own networks and want an enrolled private installation
to reach one as a remote agent. The platform must know which peer answered, prove it again on
every reconnect, and be able to cut it off so that nothing queued, reconnected or restarted keeps
authority. No OpenClaw protocol exchange, broker mediation of the peer's model and tool effects,
or bounded task against a real peer has been qualified, so ADR-0045's restriction still applies.

Separately, messaging channels (Telegram today, more providers in later slices) keyed identity on
Telegram-specific columns. Later providers need the same bindings, attempts and receipts without
a parallel set of tables, and without disturbing existing Telegram records.

## Decision

### Gateway pairing (migration 0235, part 2)

1. **Approved endpoint, single-use challenge.** An owner or admin (`policy.manage`) approves a
   normalized `wss://` endpoint (lower-case host, no credentials, query, fragment, dot segments
   or default port) for one installation of one pool. The API issues a five-minute challenge and
   returns the pairing text `aicos-gateway-pair/v1 {installation} {challenge} {endpoint} {nonce}`
   once. Only the nonce's SHA-256 is stored. A new challenge supersedes the route's open one.
   The challenge digest binds challenge, installation, installation generation, route, endpoint,
   route generation, nonce digest, expiry and credential references.
2. **The installation connects and claims.** The operator carries the text to the host. The
   private worker opens its own outbound TLS connection (raw TLS, so no redirect can be
   followed), takes the leaf certificate's SHA-256 as the peer identity and claims the challenge
   with its installation credential (never the shared pool token). Tenant, company, pool and
   installation come from the credential (`auth.worker_gateway_claim`). A claim is refused when
   the challenge is unknown, replayed, superseded, expired, issued at another installation or
   route generation, or when the endpoint differs or was redirected (which also cancels it).
   Claim and revocation lock the route row first, so they serialize.
3. **Immutable revisions.** Each successful claim is an immutable `gateway_claims` row and the
   route's next revision: peer identity and kind, transport, protocol and build (null while no
   protocol is spoken), advertised modes and capability observations, credential references
   (secret id, name and version; never a value). A changed peer always needs a fresh pairing.
4. **Generations fence everything.** The route generation advances on each disconnect or
   revocation and cancels the open challenge. The installation generation is the installation
   row's version. `gateway_route_fence` names why an effect pinned to a revision and both
   generations is stale (revoked, pool or installation revoked, stale generations, re-paired,
   identity changed). Reconnect reports, mode tests and any later dispatch check it; a restart
   cannot restore an older generation.
5. **Reconnect observations.** The installation reports each reconnect (`connected` with the
   observed identity, `unreachable`, `credentialsRequired`). A different identity records
   `identityChanged`, which stays until the route is paired again; a fenced report is recorded
   as `fenced` with its reason.
6. **Disconnect and revoke.** Disconnect is reversible only through a fresh challenge; revoke is
   terminal and idempotent (a repeat returns the original receipt). Both check the generation the
   person reviewed (412 when stale). Claims, tests and reports remain as evidence.
7. **Mode tests are refused.** A test names a mode the pinned peer advertised, the revision and
   generation reviewed. It is decided on seven checks (installation active and online, route
   current, peer identity confirmed by the installation, credentials current, live transport
   qualified, broker mediation) and recorded `refused` with the first unmet check's code. RLS
   admits nothing else from the API. Nothing is sent to a gateway, dispatched or charged.

### Shared transport identity (migration 0235, part 1)

8. **Provider-scoped accounts.** `channel_accounts` holds one account per company and provider;
   a Telegram account reuses its bot's ID (backfilled, then mirrored by trigger). Other providers
   hold credential references only. Gateway credentials are not channel accounts.
9. **Opaque external IDs.** `channel_external_ids` stores each provider's actor and conversation
   identifiers as text, immutable, unique per account and kind. Telegram numeric IDs are
   backfilled from challenges, bindings and receipts.
10. **Bindings, attempts and receipts by account.** Challenges, bindings and outbound attempts
    gain `account_id` and reference IDs; Telegram columns become optional but remain consistent
    through triggers that fill the provider-neutral columns from them. `channel_inbound_receipts`
    deduplicates inbound events per account. Existing Telegram rows, receipts and pairing keep
    their IDs and behaviour. Telegram file-return tables are not generalized here.

All new tables have ENABLE+FORCE RLS checking `auth.current_tenant_id()` and
`auth.is_active_member()`, composite tenant foreign keys, and owner-only `SECURITY DEFINER`
functions for the installation side.

## Consequences

- Operators can approve, pair, observe, disconnect and revoke a gateway route with evidence, but
  cannot run work through it. Enabling live use needs a qualified OpenClaw protocol exchange,
  broker mediation and a bounded task against a real peer, recorded as a later decision.
- Self-signed gateways need the host's trust store to accept them; the worker verifies chain and
  host name before observing the certificate.
- New messaging providers reuse accounts, external IDs, bindings, attempts and receipts.
