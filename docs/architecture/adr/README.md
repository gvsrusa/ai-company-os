# Architecture Decision Records

| ADR                                                             | Title                                                  | Status                                   |
| --------------------------------------------------------------- | ------------------------------------------------------ | ---------------------------------------- |
| [0001](0001-application-level-enterprise-os.md)                 | Application-level enterprise OS                        | Accepted (SAD); founder sign-off pending |
| [0002](0002-modular-monolith-control-plane.md)                  | Modular monolith control plane                         | Accepted (SAD)                           |
| [0003](0003-postgresql-rls-with-composite-tenant-keys.md)       | PostgreSQL RLS with composite tenant keys              | Accepted for M1                          |
| [0004](0004-real-oidc-provider-keycloak-locally.md)             | Real OIDC provider (Keycloak locally)                  | Accepted for M1                          |
| [0005](0005-native-work-engine-external-specialist-adapters.md) | Native work engine, external adapters                  | Accepted (SAD)                           |
| [0006](0006-temporal-durable-agent-runs.md)                     | Temporal for durable agent runs                        | Accepted for M3                          |
| [0013](0013-local-docker-compose-first.md)                      | Local Docker Compose first                             | Accepted for M1                          |
| [0014](0014-original-operational-ux-with-design-gates.md)       | Original operational UX with design gates              | Accepted; concept approval pending       |
| [0016](0016-bff-session-for-the-web-tier.md)                    | BFF session for the web tier                           | Accepted (user, 2026-11-16)              |
| [0017](0017-tenant-selection-via-x-tenant-id-header.md)         | Tenant selection via X-Tenant-Id                       | Accepted (user, 2026-11-16)              |
| [0018](0018-kysely-with-reviewed-sql-migrations.md)             | Kysely with reviewed SQL migrations                    | Accepted (user, 2026-11-16)              |
| [0019](0019-idempotency-key-store.md)                           | Idempotency key store                                  | Proposed default                         |
| [0020](0020-privileged-identity-functions.md)                   | Privileged identity functions (amended)                | Proposed default                         |
| [0021](0021-create-packages-only-when-they-hold-code.md)        | Create packages only when they hold code               | Proposed default                         |
| [0022](0022-contract-snapshots-in-postgres.md)                  | Contract snapshots in PostgreSQL, content-addressed    | Proposed default                         |
| [0023](0023-run-bound-worker-identity.md)                       | Run-bound worker DB identity and signed work envelopes | Proposed default                         |

ADR-0006…0012 and 0015 (Temporal, adapters, object store, graph, product communication,
sandboxes, Paperclip spike, capability requests) are recorded in SAD §21 and will be written
before the milestone that needs them.
