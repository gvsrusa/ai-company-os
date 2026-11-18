# M5 — Reuse, impact and cross-team capability requests (plan)

**Exit gate (PRD §20):** both the existing-capability and missing-capability cases work; a
breaking change identifies known downstream consumers and blocks unsafe promotion.

**Requirements:** LIF-006, LIF-007, INT-009/010, CAP-001..011, NFR-012, SEC-010/011, KNW-006 (known consumers).

## 1. Access grants and service identity (LIF-007, INT-010, SEC-010)
- `access_grants` (resolves the PRD/SAD naming difference in favour of PRD §14.1, ADR-0026).
  - Fields: consumer application → provider interface; operations (subset of the version's operations); environment; expiry.
  - Status: `requested`/`approved`/`rejected`/`revoked`.
  - Requester and approver must differ. Approver: owner/admin.
- `service_credentials`: each consumer application gets a client id and a one-time secret (stored as a hash only).
- `POST /v1/service-tokens` (client credentials) issues a 5-minute ES256 JWT:
  - Audience `interface:<id>`, scope = granted operations, `env`, `grant` id.
  - The platform signing key comes from a secret reference.
  - Published at `/.well-known/aicos-service-jwks.json`.
  - Revoked, expired or ungranted requests get no token.
- Agents never receive service credentials. Those belong to deployed applications (SEC-010).

## 2. Contract diff and change impact (LIF-006, NFR-012)
- `packages/application-catalog/diff.ts` applies conservative structural rules:
  - Breaking: removed operation; removed response property; added required request property or parameter; changed property type; narrowed enum; removed response status.
  - Unknown: anything not analysable, such as unsupported constructs or unresolvable references.
- `change_proposals` and `impact_assessments`:
  - Each stores baseline and candidate digests, the classification, findings, and known consumers (verified or declared edges on any version of the interface).
  - It also stores a coverage statement ("known consumers only"), the required checks, and the decision.
- Publishing a version that is breaking or unknown compared with the latest published version requires an **approved** change proposal for exactly that candidate digest. Otherwise the API returns 409 and promotion is blocked.
- Creating a proposal creates a migration task, in state `proposed`, in each known consumer's owning project.

## 3. Capability requests (CAP-001..011)
- **Tables:**
  - `capability_requests` (state machine per SAD §9.4 plus cancelled/expired)
  - `capability_request_links` (blocked consumer tasks)
  - `capability_decisions` (immutable)
  - `capability_deliveries`
  - `task_dependencies` (with cycle detection)
- **Routing:** the owner team is resolved from the provider application's owning project. It is never taken from the request body.
- **Decisions:** accept, reject (reason required), clarify, alternative (an existing interface version).
  - Accepting creates a provider task in the provider project.
  - People in the requester role cannot record provider decisions about their own request.
- **Blocking:** consumer tasks are blocked on submission. They become ready only when the provider delivery is verified, meaning a published interface version of the provider application plus provider evidence.
- **Closure:** only consumer verification with passing evidence closes the request (`verified_closed`). Failing evidence keeps it open.
- **Escalation:** recorded with history; there is never an automatic override.

## Tests
- Contract-diff unit corpus.
- Impact assessment against a seeded consumer, including unknown coverage when there are no edges.
- Breaking publication blocked without approval and allowed with it.
- Grants and service-token issuance: denied when ungranted, revoked or expired; JWT verified against the JWKS.
- The full capability lifecycle, plus these negative cases:
  - existing capability found
  - provider rejects
  - contract changed after publication
  - consumer tries to write the provider (denied)
  - provider done but consumer test fails
  - escalation
  - dependency cycle
- Cross-tenant matrix for every new route.
