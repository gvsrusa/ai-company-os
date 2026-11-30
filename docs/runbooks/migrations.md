# Database migrations

- Migrations live in `packages/database/migrations/` as reviewed SQL. Cargo embeds them in
  `aicos-migrate` in filename order. The Rust runner shares the original PostgreSQL ledger and
  advisory lock with older releases. Install the toolchain specified in `rust-toolchain.toml`
  with rustup or deploy the binary built by `cargo build --release --locked -p aicos-migrate`.
- Apply: `DATABASE_OWNER_URL=... pnpm db:migrate`. Always the **owner** role (`aicos_owner`),
  never the runtime role. The migrator sets `row_security=off`, so a data migration that would
  be filtered by FORCE RLS errors loudly instead of touching 0 rows.
- Policy: **forward-fix only**. No down migrations for tables that may hold evidence or audit.
  A bad migration is corrected by a new migration; restore from backup only for data loss.

## Adding a migration (checklist)

1. Add `NNNN_description.up.sql` after the last applied migration and rebuild the binary.
2. Every new table scoped by `tenant_id`/`user_id`: ENABLE + FORCE RLS, runtime policy that
   checks `auth.current_tenant_id()` **and** `auth.is_active_member()`, composite tenant FKs.
   `tests/security/db-privileges.test.ts` discovers scoped tables and fails otherwise.
3. Grant `app_runtime` only the needed privileges (column-level for UPDATE).
4. Run `pnpm test:db` (fresh, re-run, and upgrade-with-data paths in `tests/migrations`).
5. Review lock behaviour for large tables (prefer `CREATE INDEX CONCURRENTLY` in a separate
   non-transactional migration once tables are large).
6. Security-owner review for anything touching RLS, grants or `auth.*` (SAD §20.2).

Both Rust database commands use standard PostgreSQL TLS negotiation. An explicit `sslnegotiation=direct` currently returns a configuration error.
