# Database migrations

- Migrations live in `packages/database/src/migrations/` as TypeScript files with reviewed SQL
  (ADR-0018), registered in order in `migrations/index.ts`.
- Apply: `DATABASE_OWNER_URL=... pnpm db:migrate`. Always the **owner** role (`aicos_owner`),
  never the runtime role. The migrator sets `row_security=off`, so a data migration that would
  be filtered by FORCE RLS errors loudly instead of touching 0 rows.
- Policy: **forward-fix only**. No down migrations for tables that may hold evidence or audit.
  A bad migration is corrected by a new migration; restore from backup only for data loss.

## Adding a migration (checklist)

1. New file `NNNN_description.ts`; add to `migrations/index.ts`.
2. Every new table scoped by `tenant_id`/`user_id`: ENABLE + FORCE RLS, runtime policy that
   checks `auth.current_tenant_id()` **and** `auth.is_active_member()`, composite tenant FKs.
   `tests/security/db-privileges.test.ts` discovers scoped tables and fails otherwise.
3. Grant `app_runtime` only the needed privileges (column-level for UPDATE).
4. Run `pnpm test:db` (fresh, re-run, and upgrade-with-data paths in `tests/migrations`).
5. Review lock behaviour for large tables (prefer `CREATE INDEX CONCURRENTLY` in a separate
   non-transactional migration once tables are large).
6. Security-owner review for anything touching RLS, grants or `auth.*` (SAD §20.2).
