# ADR-0044: Event contract protocols, event schema evolution, environment graphs and change simulation

- **Status:** Accepted (amends ADR-0022, ADR-0026, ADR-0032)
- **Date:** 2026-11-17
- **Owner:** platform
- **Requirements:** PRD LIF-011 (broader protocol support, event schema evolution,
  environment-specific dependency graphs, change simulations); builds on ADR-0022 (content-addressed
  contract versions), ADR-0026 (change gate, grants), ADR-0032 (asset graph traversal), ADR-0037
  (drift reconciliation), ADR-0039 (deprecation)

## Context

Interfaces could only publish OpenAPI documents (`interfaces.protocol` was constrained to
`openapi` since migration 0003). Event-driven integrations had no contract, no compatibility rules
and no grants. The asset graph ignored environments even though every dependency edge records one,
and the only way to see the impact of a change was to create a change proposal, which creates
migration tasks, an artifact and audit events.

## Decisions

### 1. Three protocols, fixed per interface (migration 0028)

- `interfaces.protocol` is `openapi` | `asyncapi` | `json_schema_event`. `POST
/v1/applications/:id/interfaces` takes an optional `protocol` (default `openapi`). Existing
  interfaces keep the column default: nothing is backfilled.
- The protocol is **immutable**. `app_runtime` never had UPDATE on the column, no route changes
  it (`PATCH /v1/interfaces/:id` is strict and refuses the field), and a trigger refuses the change
  for every role (`42501`). Every version, grant, dependency and diff of an interface is therefore
  read under one protocol.

### 2. Validation without new dependencies (`packages/application-catalog/src/protocols.ts`)

- **AsyncAPI**: JSON documents of version 2.0–2.6 or 3.0 only; anything else is refused with
  `unsupported AsyncAPI version …`. The structure is checked with strict Zod schemas for the subset
  we use: info, channels, 2.x `publish`/`subscribe` operations with a message or `oneOf` messages,
  3.0 `channels` (address, messages) and `operations` (action, channel reference, messages),
  components (schemas, messages, channels, operations). Unknown fields are refused; specification
  extensions (`x-*`) are allowed. Payloads must be JSON Schema: a `schemaFormat` other than the
  AsyncAPI or JSON Schema formats (Avro, RAML, Protobuf …) is refused. A 3.0 operation must
  reference a channel under `#/channels`. Channel addresses must have no whitespace (they become
  operation names). A document without operations is refused.
- **JSON Schema event**: one event payload, `$schema` exactly
  `https://json-schema.org/draft/2020-12/schema`, whose `title` names the event
  (`[A-Za-z0-9][A-Za-z0-9._:-]{0,199}`). Known keywords are type-checked; unknown keywords are
  allowed (as in JSON Schema) and reported as `unknown` by the diff if they change.
- Every protocol refuses **external references** (`$ref`, `$dynamicRef`, `$recursiveRef` not
  starting with `#`): resolving them would fetch attacker-chosen URLs and make the snapshot
  non-reproducible (ADR-0022). Non-OpenAPI documents also refuse local references that resolve to
  nothing. OpenAPI keeps its existing validator unchanged.
- The digest (`contractDigest`, canonical JSON) is protocol-independent. Drift reconciliation
  (ADR-0037) compares canonical digests of the source file and the published version, so it is
  correct for every JSON protocol without change; the source file must still be `.json`.

### 3. Operations and grants per protocol

| Protocol            | Operation key                         | Source                                             |
| ------------------- | ------------------------------------- | -------------------------------------------------- |
| `openapi`           | `GET /orders/{id}`                    | paths × methods (unchanged)                        |
| `asyncapi`          | `SEND <channel>`, `RECEIVE <channel>` | 3.0 `action`; channel address, else the channel id |
| `json_schema_event` | `EVENT <title>`                       | the single event                                   |

- Operations are from the **application's own perspective**, as AsyncAPI 3.0 defines it. In 2.x,
  `subscribe` means other applications subscribe to what this application sends, so it becomes
  `SEND`; `publish` means they publish to this application, so it becomes `RECEIVE` (the AsyncAPI
  3.0 migration guide's mapping). `PUBLISH`/`SUBSCRIBE` are never stored or accepted as operation
  names.
- Operations are stored in the existing `interface_versions.operations` shape
  (`{method, path, operationId, summary}`): `method` holds `SEND`/`RECEIVE`/`EVENT`, `path` the
  channel or event name. Grants, knowledge facts, catalog search and service-token scopes
  (`SEND+orders.created`) work unchanged.
- `AccessGrantRequest.operations` accepts the three forms (regex in `packages/contracts`). Whether
  an operation exists for the interface's protocol is decided, as before, by membership in the
  operations of a non-retired version published for the environment; an OpenAPI operation on an
  AsyncAPI interface is simply not published there (400).

### 4. Event schema evolution: `aicos-event-diff@1`

Conservative rules from the consumer's perspective (`packages/application-catalog/src/event-diff.ts`):

- What the provider **sends** (AsyncAPI `SEND`, a JSON Schema event): a removed field, a changed
  type, or a field no longer required is **breaking**; a new field, including a new required field
  the producer must now send, is **compatible** (`info` finding); an enum or `const` gaining values
  (or becoming unrestricted), or a new message on a channel, is **potentially breaking**; a
  removed operation or message is **breaking**.
- What the provider **receives** (AsyncAPI `RECEIVE`): consumers are the senders, so a newly
  required field, a narrowed enum or a changed type is **breaking**; a new accepted message is
  `info`.
- Composed or unmodelled constructs (`oneOf`, `anyOf`, `allOf`, `not`, `if/then/else`,
  `dependent*`, `patternProperties`, `propertyNames`, `unevaluated*`, `prefixItems`, `contains`,
  dynamic/recursive refs, changed `additionalProperties`, changed boolean schemas) that differ are
  **unknown**. Unknown never becomes compatible.
- Findings are located as `<operation key> <message>.<field path>`, so the operations a change
  touches are derivable (`affectedOperations`).
- `diffForProtocol` picks `aicos-openapi-diff@1` or `aicos-event-diff@1`. The release gate
  (ADR-0026) and change proposals use the interface's protocol: breaking and unknown event changes
  need an approved proposal exactly as API changes do.

### 4a. Bounded analysis of untrusted contracts (both diff rule sets)

- Contracts are nested at most 64 levels (checked iteratively before any recursive walk); deeper
  documents, and malformed `$ref` encodings, are validation errors, never server errors.
- A diff compares each (baseline node, candidate node) pair once per operation (self-referencing
  `$ref`s cannot expand exponentially) and spends at most 10,000 comparisons; beyond that it adds an
  `unknown` finding `analysis-budget-exceeded`. Schemas nested past 32 levels add
  `analysis-depth-exceeded` (`unknown`). Neither is ever reported as compatible.
- Composed constructs are compared with references expanded on both sides, so a changed `$ref`
  target is a change. Property names are own properties only (`toString`, `__proto__` are names).
- A required name without a property schema that stops being required is breaking for readers.
- Unnamed inline messages are keyed by a digest of their content, never by position: reordering is
  not a change; changing an unnamed message reads as removed + added (conservative).
- Proposals and simulations validate the candidate before their transaction opens.

- Pair memoisation keeps outcomes, not just "seen": equality results are stored (a pair still
  being decided is assumed equal for cycles; `true` results that relied on such an assumption are
  committed only when the outermost pair holds, `false` is always kept). A structural comparison
  revisited at another location adds a `same-change-as` finding with the first location's worst
  severity, so every location (and every granted operation) that reaches a change is reported.
- `enum` and `required` lists hold at most 5,000 values (validation error otherwise); lists and
  property maps are compared through Sets in linear time and cost one step per 50 values. A diff
  returns at most 1,000 findings (most severe first, then `findings-truncated`); the verdict is
  computed from all of them.

### 5. Environment-specific dependency graphs

- `GET /v1/assets/:type/:id/graph?environment=development|staging|production`. In an environment
  a `consumes` relation is traversed only when an active, non-inferred dependency edge of that
  consumer on any version of that interface is recorded **for that environment**; a `deployed_as`
  relation only when the deployment is in that environment. Other relations (contains, produces,
  built_from, derives_from) are environment-independent. Nodes reachable only through filtered
  relations are omitted, and so are their edges. The response states the `environment` it was
  filtered by (`null` when unfiltered).
- Change proposals and simulations list direct consumers per environment
  (`consumersByEnvironment`, derived from the recorded known consumers; no schema change).

### 6. Change simulation

- `POST /v1/interfaces/:id/change-simulations {contract, semanticVersion?}` (`catalog.read`,
  HTTP 200) returns what a proposal would carry — diff, direct consumers per environment, indirect
  consumers (ADR-0032 traversal), required checks, whether publishing would need an approved
  proposal — plus **affected grants** (requested or approved, unexpired grants whose operations have
  breaking, unknown or potentially breaking findings) and **affected capability requests** (open
  provider work on the interface's application, and requests delivered on a version of this
  interface awaiting consumer verification, which a new version would invalidate).
- It **writes nothing**: the transaction is switched to `READ ONLY` after the tenant context is
  set, so any write would fail in PostgreSQL itself. No proposal, migration task, artifact,
  evidence, knowledge item, audit or outbox event is created. The integration test asserts the row
  counts of those tables are unchanged. Because nothing is recorded, an auditor may simulate.

## Consequences

- Event-driven integrations get contracts, grants, dependency tracking, impact analysis and the
  release gate with the same guarantees as HTTP APIs.
- The AsyncAPI subset is deliberately narrow. Documents using YAML, AsyncAPI 3.1+, non-JSON-Schema
  payloads, external references or operations on channels defined only under components are
  refused with explicit errors rather than half-understood.
- The coverage note still applies: only registered consumers and recorded relations are known.

## Alternatives considered

- **`@asyncapi/parser`**: large dependency tree (Spectral, network-capable `$ref` resolution);
  refused under the no-new-dependency rule and the SSRF stance of ADR-0022.
- **Simulation as a rolled-back proposal**: would run the task/artifact/audit writes and depend on
  rollback for correctness. A read-only transaction makes "writes nothing" a database guarantee.
- **Mapping 2.x `publish` to `SEND`**: matches the verb but inverts AsyncAPI's own meaning, so 2.x
  and 3.0 documents of the same application would grant opposite operations.
