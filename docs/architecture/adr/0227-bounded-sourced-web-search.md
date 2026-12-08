# ADR-0227: Bounded, sourced web search through an approved connector

- **Status:** Accepted
- **Date:** 2026-12-07
- **Source:** Cowork slice 13 "Retrieve one bounded, sourced web answer"
  (`docs/design/cowork/BATCH3.md` §13, `docs/design/cowork/DECISIONS.md` §2–3), decided under the
  founder's delegation.
- **Related:** ADR-0036 (integration tools), ADR-0207 (credential broker), migration 0079 (run
  effect fence), migration 0193 (broker receipts). Slice 13b will extend this ADR for isolated
  browser sessions.

## Context

Founders want an AI employee to answer a question from the web and show where the answer came
from. A model that can fetch arbitrary URLs would bypass the destination, credential and stop
controls every other integration passes, and retrieved pages can carry instructions aimed at the
model. Nothing in the platform can reserve or reconcile a per-query search charge today.

## Decision

1. **One built-in tool, one named connector.** `web_search` (`connector`, `query` 1–400 chars,
   `maxResults` 1–10, default 5) reads through an existing `http:<alias>` connection. The run must
   hold both grants. The worker rechecks the employee's and the company policy's current
   `allowed_tools` (and that the employee is active) at the effect, not only the run-start
   snapshot. No new connection kind, table or migration.
2. **Adapter.** `aicos_integrations::search` (`search-json-v1`) builds one
   `GET {baseUrl}/search?q=…&count=…&format=json` through `rest::Call::prepare`, so the
   connection's path scope must admit `/search` or nothing is sent. It parses the SearXNG JSON
   shape (`results[].{title,url,content}`) and the Brave Web Search shape
   (`web.results[].{title,url,description}`). Result URLs must be absolute http(s) without
   credentials or a Fetch bad port; others are dropped and counted. Titles and snippets are reduced
   to bounded plain text.
3. **Transport and effect controls.** The request uses the guarded outbound transport (one
   policy-checked DNS resolution per connection, private/loopback refused unless the connection
   allows the private network and the operator enables it). Redirects are never followed: a 3xx is
   `redirect_denied`. Responses are capped at 256 KiB and 10 s. With the credential broker
   configured (production), the broker performs the read: it now accepts an effect authorization
   named `web_search` for a GET on a connection whose `http:<alias>` grant is held, and keeps all
   its checks (run effect fence, employee/owner/sponsor, grant, destination, credential) and its
   receipt. Without a broker the worker takes the run's effect fence itself in the effect
   transaction before sending.
4. **Receipt on the tool event.** Every call records `webRetrieval` on its `TOOL_SUCCEEDED` or
   `TOOL_FAILED` event, keyed by run and tool sequence: adapter, connector, connection, query,
   bounds, safe destination (origin and path), whether a request may have been sent, HTTP status,
   retrieval time, response SHA-256, credential path, broker receipt id, `charge: "unknown"`,
   dropped count and citations (`ref` numbered across the run, rank, `search_snippet`, title, URL,
   excerpt). The existing effect identity (`run_effect_authorizations`, kind `tool`, the call's
   sequence) is reused on retry; an authorization alone never establishes retrieval. Explicit
   outcomes: `ok`, `zero_results`, `invalid_request`, `connector_not_granted`,
   `connector_inactive`, `destination_denied`, `redirect_denied`, `timeout`, `byte_limit`,
   `malformed_response`, `credential_unavailable`, `credential_rejected`, `provider_error`,
   `stopped`, `unavailable` (plus `not_permitted` and `unrecorded` on read).
5. **Untrusted results.** The model receives results inside the existing untrusted tool-result
   envelope with a note that they are data. Nothing in a result can change grants: tool decisions
   use the run's effective tools and current policy only.
6. **Read model.** `GET /v1/agent-runs/{runId}/web-retrievals[/{toolSeq}]` (`run.read`, run RLS)
   projects the receipts' contract fields only, plus the run's answer and the `[n]` citation
   numbers it used. Snippets are withheld after 30 days (DECISIONS.md §2 retention); the receipt
   remains. The run inspector shows them as "Web sources".
7. **Charge.** No provider charge is reserved or reconciled, so every receipt says
   `charge: "unknown"`. A provider that bills per query must not be connected until its charge can
   be reserved and reconciled through an existing ledger path.
8. **Isolated inspection is not enabled.** No renderer has demonstrated containment, blocked
   navigation and cleanup, so pages are never opened; every source is an ordinary external link
   and the read model reports inspection as unavailable.

## Qualification

| Operation       | Adapter / destination                         | Status                       | Evidence                                                                            |
| --------------- | --------------------------------------------- | ---------------------------- | ----------------------------------------------------------------------------------- |
| Sourced search  | `search-json-v1` → controlled local responder | Tested (not a qualification) | `tests/integration/cowork-web-retrieval.api.test.ts`, 2026-12-07                    |
| Sourced search  | SearXNG (self-hosted, permitted endpoint)     | **Not yet qualified**        | No instance or approved credentials available locally                               |
| Sourced search  | Brave Web Search API                          | **Not yet qualified**        | Needs `X-Subscription-Token` (the adapter sends Bearer) and paid-charge reservation |
| Page inspection | Isolated renderer                             | **Not yet qualified**        | Slice 13b control plane only (see the addendum); no browser runtime is qualified    |

A provider is qualified only by a recorded real retrieval with its destination and cost bounds;
the invalidation condition is any change to the adapter's request or response shape.

## Consequences

- Search ships through existing connections, grants, broker receipts and run events; no schema
  change.
- An `http:<alias>` grant used for search also permits ordinary GETs inside the same path scope,
  as it already did.
- Paid providers and page inspection remain off until their own qualification.

## Addendum (2026-12-08): isolated browser sessions (Cowork 13b)

**Source:** `docs/design/cowork/BATCH4.md` §13b, migration 0213. Decided under the founder's
delegation; Astra's Batch 4 reservations (`DECISIONS.md`).

9. **Control plane, execution disabled.** A person may ask to open one citation of a recorded
   `web_search` receipt (run, tool sequence, citation number, resolved through §6's read model and
   checked again by the database) in an isolated browser session
   (`POST /v1/agent-runs/{runId}/browser-sessions`, `run.start`). The API refuses with
   `browser_isolation_unavailable` and records nothing unless the deployment sets
   `AICOS_BROWSER_SESSIONS=enabled`, which an operator may set only once a browser worker is
   qualified (below). `aicos_render::browser::QUALIFIED_RUNTIMES` is empty, so the read model
   reports every runtime as not qualified. The ordinary external link stays available in every
   case, and a search keeps its own receipt whether or not a page is ever opened.
10. **Session record** (`browser_sessions`, ENABLE+FORCE RLS, owner-only: the opening person
    while an active member; another person, even an admin, gets 404). It holds the receipt's
    facts (query, retrieval time, response digest, broker receipt), the citation's origin and
    path but never its query string, the approved origins (the citation's origin only), the
    lifecycle state, a **generation**, an expiring **worker lease** (only the SHA-256 of the
    worker's token), the runtime identity the worker reported, and the **control holder**
    (`person`, or the run's own employee with an expiry of 1–30 minutes). Cookies, credentials,
    profiles, page bodies and URL queries are never stored; a queued navigation keeps its full
    address only until a worker takes it, then the address is erased.
11. **Lifecycle.** States: `requested`, `active`, `stopping`, `stopped`, `clearing`, `cleared`,
    `worker_lost` (lease expired, or no worker claimed a request within 2 minutes; computed on
    read), `isolation_failed`, `destination_denied` (a literal non-public address is denied at
    open; resolved addresses are denied by the worker) and `cleanup_unconfirmed`. A trigger
    enforces the transitions, a +1 version per change and a non-decreasing generation and
    control revision. Every person action needs `If-Match` with the session version. **Stop**
    and **clear** first revoke agent control (a new control revision) and supersede queued
    commands. Clear advances the generation, drops the worker's lease and asks for the profile
    (logins, local storage, cache) to be destroyed; a worker reports `cleared` only when disposal
    is verified, otherwise the session is `cleanup_unconfirmed` (quarantined) and stays claimable
    for another disposal attempt. A session no worker ever claimed has no profile: stop and clear
    settle at once (`not_started`, `nothing_to_clear`).
12. **Worker interface (frozen).** An isolated worker uses only SECURITY DEFINER functions granted
    to `aicos_worker`: `browser_session_claim` (oldest fresh request, or a clear awaiting
    disposal), `browser_session_renew` (returns the state to act on, or NULL when the lease or
    generation no longer holds), `browser_session_next_command` (fenced to the current generation
    and control revision), `browser_session_report` (≤200 sanitized events: origin, path,
    disposition, reason) and `browser_session_finish`. The run's agent runtime navigates only
    through `browser_session_agent_navigate`, inside its own run context, while it holds an
    unexpired grant at that control revision. Page text is untrusted data and never changes
    control, grants or destinations.
13. **Network policy** (`aicos_render::browser::Policy`), applied by the API to every requested
    address and by the worker at every boundary it controls (document, each redirect hop, each
    subresource, after resolving the host): absolute http(s), no credentials, no Fetch bad port,
    origin among the approved origins, every resolved address public (loopback, private,
    link-local and reserved space are refused even where the integration transport may allow
    them), GET only. Uploads, form posts, downloads to the host and credential transfer are
    blocked and reported as `blocked_action`.

### Qualification (addendum)

| Operation              | Runtime / location                           | Status                       | Evidence                                                               |
| ---------------------- | -------------------------------------------- | ---------------------------- | ---------------------------------------------------------------------- |
| Session control plane  | API + PostgreSQL, worker role played by test | Tested (not a qualification) | `tests/integration/cowork-browser-sessions.api.test.ts`, 2026-12-08    |
| Lifecycle and policy   | `aicos_render::browser` with a stand-in      | Tested (not a qualification) | `cargo test -p aicos-render` (in-memory profiles; isolates nothing)    |
| Isolated live browsing | Any browser runtime                          | **Not yet qualified**        | Needs a 2a browser runtime with constrained network, stop and disposal |

Qualifying a runtime needs a dated record naming the runtime build and sandbox, the deployment,
the owner, one real cited result followed, control granted and revoked, the job stopped and the
profile's disposal demonstrated (a login marker unreadable after clear and from another
session), with redirect/subresource denial and worker-loss recovery observed. Its invalidation
condition is any change to the runtime build, its sandbox profile or this policy. Until then
`AICOS_BROWSER_SESSIONS` stays unset in every deployment.
