# ADR-0207: Credential broker, delegated connector credentials and service-owned employees

- **Status:** Accepted
- **Date:** 2026-12-01
- **Amends:** ADR-0036 (scoped REST tool), ADR-0079 (effect fence), ADR-0201 (mandates)
- **Source:** tasks/todo.md 2b, R8, 4a; plan scorecard "Credentials kept away from untrusted
  code" and "Telling the agent's action from the human's"

## Context

The hosted Rust worker resolved connection credentials itself and called integration providers
directly. Nothing checked authority at the moment the credential was used. Nothing recorded which
downstream identity a connector call used. Private-pool workers resolve their own credentials, so
the platform cannot cut those credentials off.

## Decision

1. **One brokered operation.** Only scoped REST `GET` reads of hosted runs (`http:<alias>`) go
   through the broker. When `CREDENTIAL_BROKER_URL` is set, the hosted worker sends
   `POST /v1/agent-runs/{runId}/brokered-calls` with a run envelope it signs as the bearer. The
   body names the connection, method, path, query and the tool call's `toolSeq`. The worker never
   resolves or receives that credential. Every other operation is unchanged: read-only MCP calls
   still resolve in the hosted worker, approved writes run in the API, and private pools resolve
   on their own host.
2. **Broker checks.** The broker runs these checks in order:
   - It verifies the envelope with the deployment key, and the envelope must name the path's run.
   - The call must match a tool call of the run that the worker's own fence already authorized
     (`run_effect_authorizations`, `kind='tool'`, same seq and tool name).
   - The employee must be active (`agent_inactive`), its accountable owner an active member
     (`service_owner_inactive`), and the sponsor an active member (`sponsor_inactive`).
   - `run_effect_fence()` must pass. This migration does not redefine the fence. Its refusals keep
     their codes: `company_paused`, `fleet_stopped`, `mandate_inactive`, `knowledge_quarantined`
     and `run_effect_refused`.
   - The grant must still be active (`integration_grant_inactive`): the connection is active, and
     the run snapshot, the employee's current tools and the company policy all hold the tool.
   - The method must be `GET`, and the path must pass the connection's path scope. Otherwise the
     call is refused with `broker_destination_denied` (403).

   The broker then resolves the credential in the API process. It sends the request through the
   existing outbound transport: resolved-address checks, no redirects, a 256 KB cap and a timeout.
   It redacts the credential from the reply.

3. **Receipts.** `credential_broker_receipts` (migration 0193) holds one immutable row per
   brokered call: performed, failed or denied. A row records the destination host, method, path,
   status, denial code, credential path, credential source, delegation, sponsor and sponsor kind,
   and the effective downstream identity. The credential path is `broker`; `private_host` is
   reserved. The credential source is `shared`, `delegated` or `none`. The sponsor kind is
   `run_initiator`, `mandate_sponsor` or `service_owner`. The downstream identity is the
   delegation's account label, or `connection <account login>` for the shared credential. Only
   the tenant's service principal writes receipts. Owners, admins and auditors read them
   (`GET /v1/companies/{id}/brokered-calls`). Each receipt also has an audit row by the service
   principal.
4. **Delegated connector (R8).** `connection_delegations` lets a member attach their own
   credential reference to a REST connection. At most one delegation per member and connection is
   active. A reference that is a connection's shared credential, or that someone else has already
   delegated, is refused (`delegation_credential_conflict`). The member or an owner/admin revokes
   with If-Match. The sponsor is the mandate's sponsor when the run has a mandate, and otherwise
   the run's initiator. When the sponsor has an active delegation, the broker uses it. When the
   owner/admin sets `delegation_required` on the connection (`PUT .../delegation-policy`,
   If-Match), a sponsor with no delegation is refused with `delegation_required`. There is no
   fallback to the shared credential.
5. **Service-owned employee (4a).** An owner or admin sets `agents.service_owner_id`
   (`PUT /v1/agents/{id}/service-owner`, If-Match on the agent version) to an active member. Runs
   of that employee record the owner as `initiated_by`, and `startedBy` keeps the person who
   pressed start. A start is refused with `service_owner_inactive` while the owner is not an active
   member. Brokered calls are refused the same way. Retired or paused employees are refused at the
   broker (`agent_inactive`).
6. **Coverage view.** `GET /v1/companies/{id}/credential-coverage` lists:
   - which credential path each operation uses: `broker`, `api`, `hosted_worker` or
     `private_host`;
   - each connection's delegation state;
   - every private pool as `customer_managed` with `cutOffByPlatform: false`. The platform stops
     those runs at their next effect, but their credentials must be revoked at the provider or on
     the host.

## Consequences

- A revoked grant, paused company, revoked mandate, suspended sponsor or owner, or revoked
  delegation denies the next brokered read even when a worker skips its own checks. The
  integration test proves this with direct envelope-signed calls. Each denial is recorded.
- The worker process still holds the envelope key and its database role. A compromised hosted
  worker can therefore ask the broker for any read in the run's granted scope. It still cannot
  obtain the credential, and every call it makes is fenced and receipted.
- Credential references name company-scoped secrets, not per-person ones. A member can attach any
  reference not already in use. Owners and admins see every delegation and can revoke it.
  Per-person secret storage is not in this change.
- Not done: MCP reads, approved writes and model endpoints are not brokered. Private hosts produce
  no `private_host` receipts. The canary runtime/image replacement in 2b is out of scope.
