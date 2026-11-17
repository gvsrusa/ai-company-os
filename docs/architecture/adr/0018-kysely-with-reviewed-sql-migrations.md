# ADR-0018: Kysely with reviewed SQL migrations

- **Status:** Accepted (user decision 2026-11-16)
- **Date:** 2026-11-16
- **Owner:** Founder (approver) / Lead engineer (author)
- **Requirements:** SAD §7, §20.2

## Context

RLS correctness depends on precise control of transactions, roles and SQL.

## Decision

Kysely query builder with `pg`; migrations are TypeScript files containing reviewed raw SQL, applied by Kysely Migrator as `aicos_owner`. No auto-generated schema diffs.

## Alternatives considered

Drizzle (generated SQL needs review for policies); Prisma (awkward transaction-local settings).

## Trade-offs and costs

Hand-maintained table types in `packages/database/src/schema.ts`.

## Verification

`tests/migrations/*`.

## Re-evaluation trigger

Schema size makes hand-maintained types error-prone → adopt kysely-codegen.
