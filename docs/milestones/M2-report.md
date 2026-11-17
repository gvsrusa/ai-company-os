# Milestone 2 report — Application catalog

**Date:** 2026-11-17. **Status:** exit gate met (engineering). Design approval of the new screens
is pending, the same as for M1.

## Exit gate (PRD §20)

"Two registered systems with ownership, source and verified catalog discovery."

`tests/integration/catalog.api.test.ts` and `tests/e2e/m2-catalog.spec.ts` show this:

- Commerce API (Commerce project) and Analytics Service (Analytics project) are registered with their products.
- Commerce API publishes an immutable, content-addressed OpenAPI contract, and the stored snapshot round-trips exactly.
- Analytics' team finds the operations through tenant-scoped search, with the owner, version and digest.
- Analytics is recorded as a **declared** consumer, backed by declaration evidence.

## Delivered

- **Migration `0003_catalog`:** departments, products, applications, repositories, interfaces, interface_versions, data_assets, evidence_records and dependency_edges.
  - Every table has composite tenant/company keys.
  - FORCE RLS uses the membership predicate; the auto-discovered coverage test checks all 9 new tables.
  - Contract versions and evidence are immutable.
  - Constraints reject self-edges, edges to another provider's version, and cross-company or cross-tenant references.
- **`packages/application-catalog`:** canonical-JSON `sha256` digest and OpenAPI 3.0/3.1 validation. External `$ref` is rejected, which blocks SSRF and non-reproducible snapshots (ADR-0022).
- **API:** 16 routes, all in OpenAPI. Served routes and documented routes are verified to be identical.
- **Authz:** `catalog.read` for every role; `catalog.write` for owner, admin and member.
- **Web:** portfolio, application record, interface record (publish plus record-a-consumer) and API search.
  - Repositories show "Unverified" until an integration checks them (M4).
  - Consumer lists and search carry a "no proof of absence" note.

## Tests (clean clone, fresh volume, `pnpm verify`, exit 0)

| Suite                                                                      | Result     |
| -------------------------------------------------------------------------- | ---------- |
| Unit                                                                       | 197 passed |
| DB-backed: migrations, security, integration, contracts                    | 143 passed |
| Browser + axe (production builds)                                          | 4 passed   |
| Restore drill (now discovers every table), persistence, audit, secret scan | pass       |

## Known limits

- Dependencies are **declared** only. Verification by contract test, code or runtime comes in M5.
- Repositories are registered manually and shown as unverified. GitHub reconciliation comes in M4.
- Departments are a flat list (no hierarchy or membership yet).
- Edges across companies are rejected: an inter-company authorization model is a future decision.
- Search uses ILIKE over registered metadata and is capped at 50 results. Semantic retrieval is part of the knowledge work, not M2.
