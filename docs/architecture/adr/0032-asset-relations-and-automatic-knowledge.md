# ADR-0032: Asset relations in PostgreSQL, ingestion behind a savepoint, rule-based invalidation

- **Status:** Accepted
- **Date:** 2026-11-17
- **Requirements:** KNW-004, KNW-005, KNW-007, KNW-010, LIF-011 (lineage part); SAD §4, §6.4, §15

## Context

Knowledge must link to the assets it is about and to the evidence behind it, flow in
automatically from accepted work and published contracts, go out of date when its source changes,
and support "what is affected if this changes" questions that reach past direct consumers
(transitive consumers and data lineage). ADR-0031 built the store; this ADR covers the graph,
the ingestion hooks and invalidation.

## Decisions

1. **Relations are rows, traversal is a recursive CTE.** `asset_relations(from_type, from_id,
relation, to_type, to_id, origin, evidence_id, observed_at)` in the tenant's RLS like every
   catalog table. Types: product, application, repository, artifact, deployment, interface,
   data_asset. Relations read "from <relation> to": contains, built_from, produces, deployed_as,
   consumes, derives_from. No graph database (SAD §21 keeps that decision open; nothing here needs
   one at the sizes we serve).
   - Endpoints are polymorphic, so a BEFORE INSERT trigger checks both exist in the relation's
     tenant and company (reported as a foreign-key violation, so the API answers 404). Shapes
     are CHECKed. Rows are immutable.
   - `GET /v1/assets/:type/:id/graph?depth≤4&direction=up|down` walks with a path array as the
     cycle guard, returns the nearest 500 nodes (`truncated` when there are more) and the
     relations among them.
2. **Catalog-implied relations are written by the service layer, not triggers.** The catalog
   writes product contains application, application contains repository, application produces
   interface/data asset, and application consumes interface (from a declared, non-candidate
   dependency edge, carrying its evidence) in the same transaction as the record. Migration 0012
   backfills them once. Triggers would hide the writes from the code that owns the records and
   would need the definer's visibility; the service already runs in the member's context.
   `derives_from` (lineage) is declared by a person: `POST /v1/companies/:id/asset-relations`.
   built_from and deployed_as wait for build and deployment records (Task 10); until then no
   deployment can be an endpoint.
3. **Impact traversal.** Change proposals add `indirectConsumers`: whatever consumes or derives
   from the interface, then whatever consumes or derives from what those applications produce,
   up to 4 consumes/derives_from relations, each with the relations that lead to it. Direct
   consumers stay in `knownConsumers` (with migration tasks); indirect ones get no tasks. The
   coverage note still applies: only recorded relations are known.
4. **Ingestion runs in the triggering request, behind a savepoint.**
   - Task accepted with evidence (evidence on the task, its runs or its pull requests) → a
     `summary`, `source_type = task_completion`, scoped to the project, linked to the task
     (`origin_task_id`) and its evidence (`knowledge_evidence`). Without evidence nothing is
     recorded.
   - Interface version published → a `fact`, `source_type = api_spec`, `source_uri` = the
     version's API path, `source_revision` = the contract digest, classification of the
     interface, linked to the version and its contract-snapshot evidence.
   - If ingestion fails, `ROLLBACK TO SAVEPOINT` undoes its writes, the failure is stored in
     `knowledge_ingest_failures` (subject, SQLSTATE, message, actor, correlation id), audited as
     `knowledge.ingest_failed`, and listed at
     `GET /v1/companies/:id/knowledge/ingest-failures`. The acceptance or publication commits.
     An outbox consumer would be more decoupled but would need a principal to write as; it can
     replace this once the service principal exists.
5. **Attribution until the service principal exists.** Ingested items are recorded with
   `author_type = 'human'` and `author_id` = the person whose action caused them (the accepter or
   publisher). This is accurate about who caused the write, but it is not the automation's own
   identity. Tasks 8/9 introduce the service principal; ingestion then switches to
   `author_type = 'service'` (the CHECKs already allow summaries and facts from a service) and
   audits as `actor_type = 'service'`.
6. **Invalidation is rule-based (KNW-010).**
   - A new interface version supersedes the earlier api_spec facts of that interface
     (`superseded_by` → the new fact), in the same savepoint as the new fact.
   - A pull request refresh that observes a merged PR marks current knowledge sourced from that
     repository (`source_type = repository`, `source_uri` equal to or under the repository URL)
     whose `source_revision` differs from the observed head as `stale`. A revision of 7+
     characters that prefixes the head counts as the same commit. Open PRs do not move the
     default branch, so they mark nothing.
   - GitHub webhooks run in a flag-gated definer without a member, so they only flag the pull
     request for refresh (`needs_refresh`, existing behaviour); the stale marking happens in the
     refresh, in the refreshing member's context.

## Consequences

- Graph reads cost one recursive query plus one name lookup per asset type; depth and node caps
  bound them.
- `knowledge_items` gains `origin_task_id` / `origin_interface_version_id` (composite FKs, part
  of the immutable content) and `knowledge_evidence` links, visible only with their item.
- A large task write-up can exceed the 50 KB body limit; that is recorded as a failure, not
  truncated, so the summary never misquotes the work. API-spec facts list at most 300 operations
  and point at the full contract.
- Relations are not retired yet because nothing retires catalog records; when dependency edges
  gain a retirement path it must remove or mark the implied `consumes` relation.
