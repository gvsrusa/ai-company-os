# Backup and restore (local / development tier)

- Backup: `scripts/backup.sh [file]` → custom-format `pg_dump` taken as the cluster superuser
  (FORCE RLS hides rows from the owner role; a backup must never be silently partial).
- Restore drill: `scripts/restore-test.sh` restores into a disposable database and verifies row
  counts for every application table, the migration ledger, RLS enable/force flags and the full
  policy list, then drops the disposable database. It runs in `pnpm verify`.
- Last verified: 2026-11-17, PASS (8 tables, 2 migrations).

Production RPO/RTO are **not** defined; they depend on the deployment tier (SAD §18.3, NFR-009).
Object storage is not used in M1, so it has no backup procedure yet.
