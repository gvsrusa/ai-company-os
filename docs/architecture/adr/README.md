# Architecture Decision Records

| ADR                                                               | Title                                                                                                 | Status                                       |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| [0001](0001-application-level-enterprise-os.md)                   | Application-level enterprise OS                                                                       | Accepted (SAD); founder sign-off pending     |
| [0002](0002-modular-monolith-control-plane.md)                    | Modular monolith control plane                                                                        | Accepted (SAD)                               |
| [0003](0003-postgresql-rls-with-composite-tenant-keys.md)         | PostgreSQL RLS with composite tenant keys                                                             | Accepted for M1                              |
| [0004](0004-real-oidc-provider-keycloak-locally.md)               | Real OIDC provider (Keycloak locally)                                                                 | Accepted for M1                              |
| [0005](0005-native-work-engine-external-specialist-adapters.md)   | Native work engine, external adapters                                                                 | Accepted (SAD)                               |
| [0006](0006-temporal-durable-agent-runs.md)                       | Temporal for durable agent runs                                                                       | Accepted for M3                              |
| [0013](0013-local-docker-compose-first.md)                        | Local Docker Compose first                                                                            | Accepted for M1                              |
| [0014](0014-original-operational-ux-with-design-gates.md)         | Original operational UX with design gates                                                             | Accepted; concept approval pending           |
| [0016](0016-bff-session-for-the-web-tier.md)                      | BFF session for the web tier                                                                          | Accepted (user, 2026-11-16)                  |
| [0017](0017-tenant-selection-via-x-tenant-id-header.md)           | Tenant selection via X-Tenant-Id                                                                      | Accepted (user, 2026-11-16)                  |
| [0018](0018-kysely-with-reviewed-sql-migrations.md)               | Kysely with reviewed SQL migrations                                                                   | Accepted (user, 2026-11-16)                  |
| [0019](0019-idempotency-key-store.md)                             | Idempotency key store                                                                                 | Proposed default                             |
| [0020](0020-privileged-identity-functions.md)                     | Privileged identity functions (amended)                                                               | Proposed default                             |
| [0021](0021-create-packages-only-when-they-hold-code.md)          | Create packages only when they hold code                                                              | Proposed default                             |
| [0022](0022-contract-snapshots-in-postgres.md)                    | Contract snapshots in PostgreSQL, content-addressed                                                   | Proposed default                             |
| [0023](0023-run-bound-worker-identity.md)                         | Run-bound worker DB identity and signed work envelopes                                                | Proposed default                             |
| [0024](0024-artifacts-in-postgres.md)                             | Evidence artifacts in PostgreSQL                                                                      | Proposed default                             |
| [0025](0025-flag-gated-definer-functions.md)                      | Flag-gated definer functions for webhooks and invitations                                             | Proposed default                             |
| [0026](0026-cross-team-reuse.md)                                  | Cross-team reuse: grants, service tokens, change gate, capability requests                            | Proposed default (M5)                        |
| [0027](0027-operations-read-models.md)                            | Approval center read model, role-restricted audit reads, on-demand reconciliation                     | Proposed default (M6); amended by 0033, 0037 |
| [0028](0028-tenant-namespaced-secret-references.md)               | Tenant-chosen secret references are namespaced per tenant                                             | Accepted                                     |
| [0029](0029-work-structure-invariants-in-the-database.md)         | Organization and work invariants in the database; migrations relax FORCE RLS only in-transaction      | Accepted                                     |
| [0030](0030-member-directory-and-requirement-traceability.md)     | Member directory through a flag-gated definer; requirement trace derived on read                      | Accepted                                     |
| [0031](0031-knowledge-store-provenance-and-kinds.md)              | Knowledge store: immutable versions, authority rules as constraints, role-filtered visibility         | Accepted                                     |
| [0032](0032-asset-relations-and-automatic-knowledge.md)           | Asset relations in PostgreSQL, ingestion behind a savepoint, rule-based invalidation                  | Accepted                                     |
| [0033](0033-approval-policies-and-gated-actions.md)               | Approval policies and gated high-risk actions; the first gated action is a pull request merge         | Accepted (amends 0027)                       |
| [0034](0034-model-routing-cost-budgets-and-run-authorization.md)  | Model routing, cost budgets, OpenAI-compatible endpoints and run authorization context                | Accepted                                     |
| [0035](0035-private-outbound-only-worker-pools.md)                | Private outbound-only worker pools: activity split by task queue, pool tokens, re-validation          | Accepted                                     |
| [0036](0036-integration-hub-event-relay-and-service-principal.md) | Integration kinds, SSRF guard, MCP/REST tools, read-only DB connector, event relay, service principal | Accepted                                     |
| [0037](0037-scheduled-reconciliation-and-drift-findings.md)       | Scheduled reconciliation as the service principal, drift findings, local git adapter                  | Accepted (amends 0027)                       |
| [0038](0038-builds-deployments-and-release-approvals.md)          | Builds, artifacts, deployments; production promotion gated by approval; deployed-revision trace       | Accepted (amends 0032, 0033)                 |
| [0039](0039-capability-portfolio.md)                              | Capability portfolio: duplicates, consolidation, scheduling, reuse proposals, deprecation, migrations | Accepted (amends 0026, 0033, 0037)           |
| [0040](0040-design-systems-roles-and-implementation-review.md)    | Design systems, designer roles, implemented-UI review and deviation tracking                          | Accepted                                     |
| [0041](0041-signals-remediation-and-attestations.md)              | Operational signals, remediation change records, service ownership and policy attestations            | Accepted                                     |

ADR-0006…0012 and 0015 (Temporal, adapters, object store, graph, product communication,
sandboxes, Paperclip spike, capability requests) are recorded in SAD §21 and will be written
before the milestone that needs them.
